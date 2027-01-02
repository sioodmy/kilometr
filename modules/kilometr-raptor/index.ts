const STATUS_NET_MISSING = -1;
const WHEELCHAIR_QUERY_MAGIC = 0x57434852;
const FOOT_QUERY_MAGIC = 0x464f4f54; // "FOOT"
const RAIL_QUERY_MAGIC = 0x5241494c; // "RAIL"
const TRAM_QUERY_MAGIC = 0x5452414d; // "TRAM"
const SUBW_QUERY_MAGIC = 0x53554257; // "SUBW"
const BUS_QUERY_MAGIC = 0x42555320; // "BUS "
const BIKE_QUERY_MAGIC = 0x42494b45; // "BIKE"
const BIKE_DETAILED_MAGIC = 0x424b4e56; // "BKNV"
const WALK_DETAILED_MAGIC = 0x574b4e56; // "WKNV"

export type LocalRouteMode = "foot" | "rail" | "tram" | "subway" | "bus" | "bike";

function magicForRouteMode(mode: boolean | LocalRouteMode): number {
  if (mode === true || mode === "rail") return RAIL_QUERY_MAGIC;
  if (mode === "tram") return TRAM_QUERY_MAGIC;
  if (mode === "subway") return SUBW_QUERY_MAGIC;
  if (mode === "bus") return BUS_QUERY_MAGIC;
  if (mode === "bike") return BIKE_QUERY_MAGIC;
  return FOOT_QUERY_MAGIC;
}

type NativeKilometrRaptorModule = {
  isAvailable(): boolean;
  hasNetworkSync(netId: number): boolean;
  loadNetworkSync(netId: number, packedNet: Uint8Array): boolean;
  dropNetworkSync(netId: number): void;
  clearNetworksSync(): void;
  runQuerySync(packedQuery: Uint8Array): Uint8Array | null;
  hasFootTileSync(tx: number, ty: number): boolean;
  loadFootTileSync(tx: number, ty: number, mvtBytes: Uint8Array): boolean;
  clearFootTilesSync(): void;
  routeFootSync(packedReq: Uint8Array): Uint8Array | null;
  invokeSync(cmd: number, payload: Uint8Array): Uint8Array | null;
  hasNetwork(netId: number): Promise<boolean>;
  loadNetwork(netId: number, packedNet: Uint8Array): Promise<boolean>;
  dropNetwork(netId: number): Promise<void>;
  clearNetworks(): Promise<void>;
  runQuery(packedQuery: Uint8Array): Promise<Uint8Array | null>;
  hasFootTile(tx: number, ty: number): Promise<boolean>;
  loadFootTile(tx: number, ty: number, mvtBytes: Uint8Array): Promise<boolean>;
  loadFootTileFromPack(tx: number, ty: number): Promise<boolean>;
  clearFootTiles(): Promise<void>;
  routeFoot(packedReq: Uint8Array): Promise<Uint8Array | null>;
  invoke(cmd: number, payload: Uint8Array): Promise<Uint8Array | null>;
  decompressGzipFile?(sourcePath: string, destPath: string): Promise<boolean>;
};

type WasmExports = {
  memory: WebAssembly.Memory;
  raptor_alloc(size: number): number;
  raptor_dealloc(ptr: number, size: number): void;
  raptor_scratch_ptr(minCap: number): number;
  raptor_invoke(cmd: number, ptr: number, len: number): number;
  raptor_has_network(netId: number): number;
  raptor_load_network(netId: number, ptr: number, len: number): number;
  raptor_drop_network(netId: number): void;
  raptor_clear_networks(): void;
  raptor_run_query(ptr: number, len: number): number;
  raptor_result_ptr(): number;
  raptor_has_foot_tile(tx: number, ty: number): number;
  raptor_load_foot_tile(tx: number, ty: number, ptr: number, len: number): number;
  raptor_clear_foot_tiles(): void;
  raptor_route_foot(ptr: number, len: number): number;
};

let cachedNative: NativeKilometrRaptorModule | null | undefined;
let cachedWasm: WasmExports | null = null;
let wasmInitPromise: Promise<WasmExports | null> | null = null;

const nativeLoadedNetIds = new Set<number>();
const nativeInflightLoads = new Map<number, Promise<boolean>>();
const wasmLoadedNetIds = new Set<number>();

/** @public Host NitroUI dostarcza własną warstwę natywną. */
export function installNativeRaptorRuntime(runtime: NativeKilometrRaptorModule): void {
  cachedNative = runtime;
}

function getNativeModule(): NativeKilometrRaptorModule | null {
  if (cachedNative !== undefined) return cachedNative;
  try {
    const expoGlobal = (
      globalThis as unknown as {
        expo?: { modules?: Record<string, unknown> };
      }
    ).expo;
    const mod = expoGlobal?.modules?.KilometrRaptor as
      | NativeKilometrRaptorModule
      | undefined;
    if (mod && typeof mod.isAvailable === "function" && mod.isAvailable()) {
      cachedNative = mod;
      return mod;
    }
  } catch {
    // Fallback to compiled Rust WASM module.
  }
  cachedNative = null;
  return null;
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256);
  for (let i = 0; i < alphabet.length; i++) {
    lookup[alphabet.charCodeAt(i)] = i;
  }
  const cleanLen = b64.length;
  let pad = 0;
  if (cleanLen > 0 && b64[cleanLen - 1] === "=") pad++;
  if (cleanLen > 1 && b64[cleanLen - 2] === "=") pad++;
  const outLen = ((cleanLen * 3) >> 2) - pad;
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < cleanLen; i += 4) {
    const c0 = lookup[b64.charCodeAt(i)];
    const c1 = lookup[b64.charCodeAt(i + 1)];
    const c2 = lookup[b64.charCodeAt(i + 2)];
    const c3 = lookup[b64.charCodeAt(i + 3)];
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

/**
 * Asynchroniczna inicjalizacja modułu WASM (wymagana w przeglądarce, gdzie
 * synchroniczny `new WebAssembly.Module` ma limit 4 KB na głównym wątku).
 */
async function initRaptorWasmAsync(): Promise<boolean> {
  if (getNativeModule()) return true;
  if (cachedWasm) return true;
  if (typeof WebAssembly === 'undefined') return false;
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      try {
        const { RAPTOR_WASM_BASE64 } = await import("./wasmBase64");
        const wasmBytes = decodeBase64(RAPTOR_WASM_BASE64);
        const instantiated = await WebAssembly.instantiate(wasmBytes as BufferSource, {});
        cachedWasm = instantiated.instance.exports as unknown as WasmExports;
        return cachedWasm;
      } catch {
        wasmInitPromise = null;
        return null;
      }
    })();
  }
  const exports = await wasmInitPromise;
  return exports != null;
}

function getWasmExports(): WasmExports | null {
  if (cachedWasm) return cachedWasm;
  if (typeof WebAssembly === 'undefined') return null;
  if (typeof process !== 'undefined' && !!process.versions?.node && typeof window === 'undefined') {
    try {
      const req: any = typeof globalThis !== 'undefined' && (globalThis as any).__non_webpack_require__ ? (globalThis as any).__non_webpack_require__ : eval('require');
      const { RAPTOR_WASM_BASE64 } = req('./wasmBase64');
      const wasmBytes = decodeBase64(RAPTOR_WASM_BASE64);
      const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes as BufferSource), {});
      cachedWasm = inst.exports as unknown as WasmExports;
      return cachedWasm;
    } catch {
      return null;
    }
  }
  // Wasm ładuje się dynamicznie w osobnym chunku; inicjujemy w tle dla kolejnych zapytań.
  void initRaptorWasmAsync();
  return null;
}

function readStatus(bytes: Uint8Array | null): number {
  if (!bytes || bytes.byteLength < 4) return -2;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getInt32(0, true);
}

export function isRaptorNetworkLoaded(netId: number): boolean {
  return nativeLoadedNetIds.has(netId) || wasmLoadedNetIds.has(netId);
}

async function ensureNativeNetworkAsync(
  nativeMod: NativeKilometrRaptorModule,
  netId: number,
  getPackedNet: () => Uint8Array,
  forceReload = false
): Promise<boolean> {
  if (!forceReload && nativeLoadedNetIds.has(netId)) {
    return true;
  }
  const inflight = nativeInflightLoads.get(netId);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      // ID sieci jest przydzielane monotonicznie w JS; pierwszy load nie wymaga
      // dodatkowego round-tripu hasNetwork przez mostek (retry na STATUS_NET_MISSING
      // pokrywa ewentualny restart natywnego modułu).
      const packed = getPackedNet();
      const ok = await nativeMod.loadNetwork(netId, packed);
      if (ok) {
        nativeLoadedNetIds.add(netId);
      }
      return ok;
    } finally {
      nativeInflightLoads.delete(netId);
    }
  })();

  nativeInflightLoads.set(netId, task);
  return task;
}

function ensureNativeNetworkSync(
  nativeMod: NativeKilometrRaptorModule,
  netId: number,
  getPackedNet: () => Uint8Array,
  forceReload = false
): boolean {
  if (!forceReload && nativeLoadedNetIds.has(netId)) {
    return true;
  }
  if (!forceReload && nativeMod.hasNetworkSync(netId)) {
    nativeLoadedNetIds.add(netId);
    return true;
  }
  const ok = nativeMod.loadNetworkSync(netId, getPackedNet());
  if (ok) {
    nativeLoadedNetIds.add(netId);
  }
  return ok;
}

function ensureWasmNetworkSync(
  wasm: WasmExports | null,
  netId: number,
  getPackedNet: () => Uint8Array,
  forceReload = false
): boolean {
  if (!wasm) return false;
  if (!forceReload && wasmLoadedNetIds.has(netId)) {
    return true;
  }
  if (!forceReload && wasm.raptor_has_network(netId) === 1) {
    wasmLoadedNetIds.add(netId);
    return true;
  }
  const packed = getPackedNet();
  const ptr = wasm.raptor_alloc(packed.byteLength);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, packed.byteLength).set(packed);
    const ok = wasm.raptor_load_network(netId, ptr, packed.byteLength) === 1;
    if (ok) {
      wasmLoadedNetIds.add(netId);
    }
    return ok;
  } finally {
    wasm.raptor_dealloc(ptr, packed.byteLength);
  }
}

function runWasmQuerySync(
  netId: number,
  getPackedNet: () => Uint8Array,
  packedQuery: Uint8Array
): Uint8Array | null {
  const wasm = getWasmExports();
  if (!wasm) return null;
  if (!ensureWasmNetworkSync(wasm, netId, getPackedNet, false)) {
    return null;
  }

  const execOnce = (): Uint8Array | null => {
    const len = packedQuery.byteLength;
    if (typeof wasm.raptor_scratch_ptr === "function") {
      const qPtr = wasm.raptor_scratch_ptr(len);
      new Uint8Array(wasm.memory.buffer, qPtr, len).set(packedQuery);
      const outLen = wasm.raptor_run_query(qPtr, len);
      if (outLen === 0) return null;
      const outPtr = wasm.raptor_result_ptr();
      return new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
    }
    const qPtr = wasm.raptor_alloc(len);
    try {
      new Uint8Array(wasm.memory.buffer, qPtr, len).set(packedQuery);
      const outLen = wasm.raptor_run_query(qPtr, len);
      if (outLen === 0) return null;
      const outPtr = wasm.raptor_result_ptr();
      return new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
    } finally {
      wasm.raptor_dealloc(qPtr, len);
    }
  };

  let res = execOnce();
  if (readStatus(res) === STATUS_NET_MISSING) {
    wasmLoadedNetIds.delete(netId);
    if (!ensureWasmNetworkSync(wasm, netId, getPackedNet, true)) {
      return null;
    }
    res = execOnce();
  }
  return res;
}

export async function warmupRaptorNetworkAsync(
  netId: number,
  getPackedNet: () => Uint8Array
): Promise<boolean> {
  const nativeMod = getNativeModule();
  if (nativeMod) {
    return ensureNativeNetworkAsync(nativeMod, netId, getPackedNet, false);
  }
  if (!cachedWasm) await initRaptorWasmAsync();
  const wasm = getWasmExports();
  if (!wasm) return false;
  return ensureWasmNetworkSync(wasm, netId, getPackedNet, false);
}

export async function runRaptorQueryAsync(
  netId: number,
  getPackedNet: () => Uint8Array,
  packedQuery: Uint8Array
): Promise<Uint8Array | null> {
  const nativeMod = getNativeModule();
  if (nativeMod) {
    const loaded = await ensureNativeNetworkAsync(
      nativeMod,
      netId,
      getPackedNet,
      false
    );
    if (!loaded) return null;
    let res = await nativeMod.runQuery(packedQuery);
    if (readStatus(res) === STATUS_NET_MISSING) {
      nativeLoadedNetIds.delete(netId);
      const reloaded = await ensureNativeNetworkAsync(
        nativeMod,
        netId,
        getPackedNet,
        true
      );
      if (!reloaded) return null;
      res = await nativeMod.runQuery(packedQuery);
    }
    return res;
  }
  if (!cachedWasm) await initRaptorWasmAsync();
  return runWasmQuerySync(netId, getPackedNet, packedQuery);
}

export function runRaptorQuerySync(
  netId: number,
  getPackedNet: () => Uint8Array,
  packedQuery: Uint8Array
): Uint8Array | null {
  const nativeMod = getNativeModule();
  if (nativeMod) {
    if (!ensureNativeNetworkSync(nativeMod, netId, getPackedNet, false)) {
      return null;
    }
    let res = nativeMod.runQuerySync(packedQuery);
    if (readStatus(res) === STATUS_NET_MISSING) {
      nativeLoadedNetIds.delete(netId);
      if (!ensureNativeNetworkSync(nativeMod, netId, getPackedNet, true)) {
        return null;
      }
      res = nativeMod.runQuerySync(packedQuery);
    }
    return res;
  }
  return runWasmQuerySync(netId, getPackedNet, packedQuery);
}

export function dropRaptorNetwork(netId: number): void {
  nativeLoadedNetIds.delete(netId);
  nativeInflightLoads.delete(netId);
  wasmLoadedNetIds.delete(netId);
  const nativeMod = getNativeModule();
  if (nativeMod) {
    try {
      nativeMod.dropNetworkSync(netId);
    } catch {
      // Ignore native teardown errors.
    }
  }
  if (cachedWasm) {
    try {
      cachedWasm.raptor_drop_network(netId);
    } catch {
      // Ignore WASM teardown errors.
    }
  }
}

export function clearRaptorNetworks(): void {
  nativeLoadedNetIds.clear();
  nativeInflightLoads.clear();
  wasmLoadedNetIds.clear();
  const nativeMod = getNativeModule();
  if (nativeMod) {
    try {
      nativeMod.clearNetworksSync();
    } catch {
      // Ignore native teardown errors.
    }
  }
  if (cachedWasm) {
    try {
      cachedWasm.raptor_clear_networks();
    } catch {
      // Ignore WASM teardown errors.
    }
  }
}

export function hasFootTileSync(tx: number, ty: number): boolean {
  const nativeMod = getNativeModule();
  if (nativeMod) {
    return nativeMod.hasFootTileSync(tx, ty);
  }
  const wasm = getWasmExports();
  return wasm ? wasm.raptor_has_foot_tile(tx, ty) === 1 : false;
}

export async function ensureFootTileFromPackAsync(
  tx: number,
  ty: number
): Promise<boolean> {
  const nativeMod = getNativeModule();
  if (!nativeMod) return false;
  try {
    return await nativeMod.loadFootTileFromPack(tx, ty);
  } catch {
    return false;
  }
}

export async function loadFootTileAsync(
  tx: number,
  ty: number,
  mvtBytes: Uint8Array
): Promise<boolean> {
  if (mvtBytes.byteLength === 0) return false;
  const nativeMod = getNativeModule();
  if (nativeMod) {
    return nativeMod.loadFootTile(tx, ty, mvtBytes);
  }
  if (!cachedWasm) await initRaptorWasmAsync();
  return loadFootTileSync(tx, ty, mvtBytes);
}

function loadFootTileSync(
  tx: number,
  ty: number,
  mvtBytes: Uint8Array
): boolean {
  if (mvtBytes.byteLength === 0) return false;
  const nativeMod = getNativeModule();
  if (nativeMod) {
    return nativeMod.loadFootTileSync(tx, ty, mvtBytes);
  }
  const wasm = getWasmExports();
  if (!wasm) return false;
  const ptr = wasm.raptor_alloc(mvtBytes.byteLength);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, mvtBytes.byteLength).set(mvtBytes);
    return wasm.raptor_load_foot_tile(tx, ty, ptr, mvtBytes.byteLength) === 1;
  } finally {
    wasm.raptor_dealloc(ptr, mvtBytes.byteLength);
  }
}

export type FootCrossing = [lat1: number, lon1: number, lat2: number, lon2: number, kerb: number];

function packFootWaypoints(
  waypoints: ReadonlyArray<readonly [number, number]>,
  mode: boolean | LocalRouteMode = "foot",
  crossings?: readonly FootCrossing[],
): Uint8Array {
  const buf = new ArrayBuffer(8 + waypoints.length * 16 + (crossings?.length ?? 0) * 36);
  const view = new DataView(buf);
  view.setUint32(0, crossings ? WHEELCHAIR_QUERY_MAGIC : magicForRouteMode(mode), true);
  view.setUint32(4, waypoints.length, true);
  let offset = 8;
  for (let i = 0; i < waypoints.length; i++) {
    view.setFloat64(offset, waypoints[i][0], true);
    view.setFloat64(offset + 8, waypoints[i][1], true);
    offset += 16;
  }
  if (crossings) {
    for (const [lat1, lon1, lat2, lon2, kerb] of crossings) {
      view.setFloat64(offset, lat1, true);
      view.setFloat64(offset + 8, lon1, true);
      view.setFloat64(offset + 16, lat2, true);
      view.setFloat64(offset + 24, lon2, true);
      view.setUint32(offset + 32, kerb, true);
      offset += 36;
    }
  }
  return new Uint8Array(buf);
}

function unpackFootRoute(bytes: Uint8Array | null): [number, number][] | null {
  if (!bytes || bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const status = view.getInt32(0, true);
  if (status !== 0) return null;
  const count = view.getUint32(4, true);
  if (count < 2 || bytes.byteLength < 8 + count * 16) return null;
  const out: [number, number][] = new Array(count);
  let offset = 8;
  for (let i = 0; i < count; i++) {
    const lat = view.getFloat64(offset, true);
    const lon = view.getFloat64(offset + 8, true);
    out[i] = [lat, lon];
    offset += 16;
  }
  return out;
}

/** Trasa piesza synchronicznie, przez moduł natywny albo wasm. */
function routeFootWaypointsSync(
  waypoints: ReadonlyArray<readonly [number, number]>,
  mode: boolean | LocalRouteMode = "foot",
  crossings?: readonly FootCrossing[],
): [number, number][] | null {
  if (waypoints.length < 2) return null;
  const packed = packFootWaypoints(waypoints, mode, crossings);
  const nativeMod = getNativeModule();
  if (nativeMod) {
    return unpackFootRoute(nativeMod.routeFootSync(packed));
  }
  const wasm = getWasmExports();
  if (!wasm) return null;
  const ptr = wasm.raptor_alloc(packed.byteLength);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, packed.byteLength).set(packed);
    const outLen = wasm.raptor_route_foot(ptr, packed.byteLength);
    if (outLen === 0) return null;
    const outPtr = wasm.raptor_result_ptr();
    const res = new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
    return unpackFootRoute(res);
  } finally {
    wasm.raptor_dealloc(ptr, packed.byteLength);
  }
}

export async function routeFootWaypointsAsync(
  waypoints: ReadonlyArray<readonly [number, number]>,
  mode: boolean | LocalRouteMode = "foot",
  crossings?: readonly FootCrossing[],
): Promise<[number, number][] | null> {
  if (waypoints.length < 2) return null;
  const packed = packFootWaypoints(waypoints, mode, crossings);
  const nativeMod = getNativeModule();
  if (nativeMod) {
    const res = await nativeMod.routeFoot(packed);
    return unpackFootRoute(res);
  }
  if (!cachedWasm) await initRaptorWasmAsync();
  return routeFootWaypointsSync(waypoints, mode, crossings);
}

export const CMD_FUZZY = 10;
export const CMD_LOAD_STOPS = 11;
export const CMD_STOPS_QUERY = 12;
export const CMD_DEDUPE_AND_SORT = 14;
export const CMD_ADDRESSES = 17;
export const CMD_LIVE_LOAD_SCHEDULE = 25;
export const CMD_LIVE_MATCH_BATCH = 26;
export const CMD_MATCH_ZB_KD = 22;
export const CMD_PLAN_MATCH = 31;
const CMD_BIKE_ROUTE_DETAILED = 34;

async function routeDetailedRawAsync(
  waypoints: ReadonlyArray<readonly [number, number]>,
  magic: number,
): Promise<string | null> {
  if (waypoints.length < 2) return null;
  const buf = new ArrayBuffer(8 + waypoints.length * 16);
  const view = new DataView(buf);
  view.setUint32(0, magic, true);
  view.setUint32(4, waypoints.length, true);
  let offset = 8;
  for (const [lat, lon] of waypoints) {
    view.setFloat64(offset, lat, true);
    view.setFloat64(offset + 8, lon, true);
    offset += 16;
  }
  const bytes = await invokeRustAsync(CMD_BIKE_ROUTE_DETAILED, new Uint8Array(buf));
  if (!bytes || bytes.byteLength === 0) return null;
  return decodeUtf8(bytes);
}

export async function routeBikeDetailedRawAsync(
  waypoints: ReadonlyArray<readonly [number, number]>,
): Promise<string | null> {
  return routeDetailedRawAsync(waypoints, BIKE_DETAILED_MAGIC);
}

export async function routeWalkDetailedRawAsync(
  waypoints: ReadonlyArray<readonly [number, number]>,
): Promise<string | null> {
  return routeDetailedRawAsync(waypoints, WALK_DETAILED_MAGIC);
}

function invokeWasmSync(cmd: number, payload: Uint8Array): Uint8Array | null {
  const wasm = getWasmExports();
  if (!wasm) return null;
  const len = payload.byteLength;
  const ptr = len > 0 ? wasm.raptor_scratch_ptr(len) : 0;
  if (len > 0) {
    new Uint8Array(wasm.memory.buffer, ptr, len).set(payload);
  }
  const outLen = wasm.raptor_invoke(cmd, ptr, len);
  if (outLen === 0) return null;
  const outPtr = wasm.raptor_result_ptr();
  return new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
}

export function invokeRustSync(
  cmd: number,
  payload: Uint8Array
): Uint8Array | null {
  const nativeMod = getNativeModule();
  if (nativeMod && typeof nativeMod.invokeSync === "function") {
    return nativeMod.invokeSync(cmd, payload);
  }
  return invokeWasmSync(cmd, payload);
}

/** Czy `invokeRustAsync` wykonuje pracę na natywnym wątku roboczym (poza wątkiem JS). */
export function isNativeRustAsyncAvailable(): boolean {
  const nativeMod = getNativeModule();
  return Boolean(nativeMod && typeof nativeMod.invoke === "function");
}

/** Asynchroniczne wywołanie komendy Rust na wątku roboczym (Android/iOS), z fallbackiem WASM. */
export async function invokeRustAsync(
  cmd: number,
  payload: Uint8Array
): Promise<Uint8Array | null> {
  const nativeMod = getNativeModule();
  if (nativeMod && typeof nativeMod.invoke === "function") {
    return nativeMod.invoke(cmd, payload);
  }
  if (!cachedWasm) await initRaptorWasmAsync();
  return invokeWasmSync(cmd, payload);
}

export async function decompressGzipFile(
  sourcePath: string,
  destPath: string
): Promise<boolean> {
  const nativeMod = getNativeModule();
  if (nativeMod && typeof nativeMod.decompressGzipFile === "function") {
    return nativeMod.decompressGzipFile(sourcePath, destPath);
  }
  const isNode = typeof process !== "undefined" && !!process.versions?.node;
  if (isNode) {
    try {
      const req: any = typeof globalThis !== "undefined" && (globalThis as any).__non_webpack_require__ ? (globalThis as any).__non_webpack_require__ : eval("require");
      const fsModule = req("node:fs");
      const zlibModule = req("node:zlib");
      const src = sourcePath.replace(/^file:\/\//, "");
      const dst = destPath.replace(/^file:\/\//, "");
      await new Promise((resolve, reject) => {
        const inStream = fsModule.createReadStream(src);
        const gunzip = zlibModule.createGunzip();
        const outStream = fsModule.createWriteStream(dst);
        inStream
          .pipe(gunzip)
          .pipe(outStream)
          .on("finish", () => resolve(undefined))
          .on("error", reject);
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const sharedEncoder =
  typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const sharedDecoder =
  typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

export function encodeUtf8(str: string): Uint8Array {
  if (sharedEncoder) return sharedEncoder.encode(str);
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const c2 = str.charCodeAt(++i);
      const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      out.push(
        0xe0 | (c >> 12),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

function decodeUtf8(bytes: Uint8Array): string {
  if (sharedDecoder) return sharedDecoder.decode(bytes);
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      const b1 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const cp =
        (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

export class BinaryWriter {
  private buf: ArrayBuffer;
  private u8: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new ArrayBuffer(initialCapacity);
    this.u8 = new Uint8Array(this.buf);
    this.view = new DataView(this.buf);
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < need) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap);
    const nextU8 = new Uint8Array(nextBuf);
    nextU8.set(this.u8.subarray(0, this.pos));
    this.buf = nextBuf;
    this.u8 = nextU8;
    this.view = new DataView(nextBuf);
  }

  u8Val(v: number): this {
    this.ensure(1);
    this.u8[this.pos++] = v & 0xff;
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
    return this;
  }

  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
    return this;
  }

  f64(v: number): this {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
    return this;
  }

  str(s: string): this {
    if (!s) {
      this.u16(0);
      return this;
    }
    if (sharedEncoder) return this.strBytes(sharedEncoder.encode(s));
    // W Hermes bez TextEncoder kodujemy UTF-8 wprost do bufora, bez tablicy pośredniej i kopii Uint8Array.
    const maxBytes = s.length * 3;
    this.ensure(2 + maxBytes);
    const lenPos = this.pos;
    let p = lenPos + 2;
    const endLimit = lenPos + 2 + 0xffff;
    const u8 = this.u8;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) {
        if (p + 1 > endLimit) break;
        u8[p++] = c;
      } else if (c < 0x800) {
        if (p + 2 > endLimit) break;
        u8[p++] = 0xc0 | (c >> 6);
        u8[p++] = 0x80 | (c & 0x3f);
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        if (p + 4 > endLimit) break;
        const c2 = s.charCodeAt(++i);
        const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
        u8[p++] = 0xf0 | (cp >> 18);
        u8[p++] = 0x80 | ((cp >> 12) & 0x3f);
        u8[p++] = 0x80 | ((cp >> 6) & 0x3f);
        u8[p++] = 0x80 | (cp & 0x3f);
      } else {
        if (p + 3 > endLimit) break;
        u8[p++] = 0xe0 | (c >> 12);
        u8[p++] = 0x80 | ((c >> 6) & 0x3f);
        u8[p++] = 0x80 | (c & 0x3f);
      }
    }
    this.view.setUint16(lenPos, p - (lenPos + 2), true);
    this.pos = p;
    return this;
  }

  /** Zapisuje wcześniej zakodowany string UTF-8 bez powtórnej alokacji. */
  strBytes(bytes: Uint8Array): this {
    const len = Math.min(bytes.byteLength, 0xffff);
    if (len === 0) {
      this.u16(0);
      return this;
    }
    this.ensure(2 + len);
    this.view.setUint16(this.pos, len, true);
    this.pos += 2;
    this.u8.set(bytes.subarray(0, len), this.pos);
    this.pos += len;
    return this;
  }

  finish(): Uint8Array {
    return this.u8.subarray(0, this.pos);
  }
}

export class BinaryReader {
  private view: DataView;
  private u8: Uint8Array;
  public pos = 0;

  constructor(bytes: Uint8Array) {
    this.u8 = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8Val(): number {
    return this.u8[this.pos++];
  }

  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  str(): string {
    const len = this.u16();
    if (len === 0) return "";
    const sub = this.u8.subarray(this.pos, this.pos + len);
    this.pos += len;
    return decodeUtf8(sub);
  }
}
