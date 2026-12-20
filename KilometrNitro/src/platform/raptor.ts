import { OfflineFiles } from 'app-offlinefiles';
import { RaptorRuntime } from 'app-raptorruntime';
import { gunzipSync } from 'fflate';
import { installNativeRaptorRuntime } from '../../../modules/kilometr-raptor';
import { TILE_PACK_ENTRY_BYTES, TILE_PACK_HEADER_BYTES, parseTilePackHeader } from '../../../src/services/tilePack';
import { asArrayBuffer, cacheDirectory, documentDirectory } from './files';

const actions = {
  hasNetwork: 0,
  loadNetwork: 1,
  dropNetwork: 2,
  clearNetworks: 3,
  query: 4,
  hasTile: 5,
  loadTile: 6,
  clearTiles: 7,
  route: 8,
  invoke: 9,
};

function sync(action: number, a = 0, b = 0, bytes?: Uint8Array): Uint8Array {
  return new Uint8Array(RaptorRuntime.dispatchSync(action, a, b, bytes && asArrayBuffer(bytes)));
}

async function run(action: number, a = 0, b = 0, bytes?: Uint8Array): Promise<Uint8Array> {
  const result = await RaptorRuntime.dispatch(action, a, b, bytes && asArrayBuffer(bytes));
  return new Uint8Array(result);
}

const okay = (result: Uint8Array) => result[0] === 1;
const nonEmpty = (result: Uint8Array) => result.length ? result : null;
const tileDirectory = `${cacheDirectory}foot-tiles/`;

function tileCachePath(x: number, y: number) {
  return `${tileDirectory}14_${x}_${y}.pbf`;
}

async function readPackTile(path: string, x: number, y: number): Promise<Uint8Array | undefined> {
  const { size } = await OfflineFiles.info(path);
  const header = parseTilePackHeader(new Uint8Array(await OfflineFiles.read(path, 0, TILE_PACK_HEADER_BYTES)));
  if (!header || header.maxZoom < 14) return;
  const dataStart = TILE_PACK_HEADER_BYTES + header.tileCount * TILE_PACK_ENTRY_BYTES;
  if (dataStart > size) return;
  let left = 0;
  let right = header.tileCount - 1;
  while (left <= right) {
    const index = Math.floor((left + right) / 2);
    const start = TILE_PACK_HEADER_BYTES + index * TILE_PACK_ENTRY_BYTES;
    const bytes = await OfflineFiles.read(path, start, TILE_PACK_ENTRY_BYTES);
    if (bytes.byteLength !== TILE_PACK_ENTRY_BYTES) return;
    const entry = new DataView(bytes);
    const order = entry.getUint8(12) - 14 || entry.getUint16(13, true) - x || entry.getUint16(15, true) - y;
    if (order < 0) {
      left = index + 1;
    } else if (order > 0) {
      right = index - 1;
    } else {
      const offset = entry.getUint32(4, true) * 0x100000000 + entry.getUint32(0, true);
      const length = entry.getUint32(8, true);
      if (offset < dataStart || length === 0 || length > 32 * 1024 * 1024 || offset + length > size) return;
      const tile = new Uint8Array(await OfflineFiles.read(path, offset, length));
      if (tile.byteLength !== length) return;
      return header.version === 2 ? gunzipSync(tile) : tile;
    }
  }
}

async function loadTileFromPack(x: number, y: number): Promise<boolean> {
  if (okay(await run(actions.hasTile, x, y))) return true;
  const mapDirectory = `${documentDirectory}maps/`;
  const maps = await OfflineFiles.list(mapDirectory).catch(() => []);
  for (const name of maps.filter((name) => name.endsWith('-tiles.ktp')).sort()) {
    const tile = await readPackTile(mapDirectory + name, x, y).catch(() => undefined);
    if (tile && okay(await run(actions.loadTile, x, y, tile))) return true;
  }
  const bytes = await OfflineFiles.read(tileCachePath(x, y)).catch(() => undefined);
  return Boolean(bytes && okay(await run(actions.loadTile, x, y, new Uint8Array(bytes))));
}

export function registerRaptor(): void {
  installNativeRaptorRuntime({
    isAvailable: () => true,
    hasNetworkSync: (id) => okay(sync(actions.hasNetwork, id)),
    loadNetworkSync: (id, bytes) => okay(sync(actions.loadNetwork, id, 0, bytes)),
    dropNetworkSync: (id) => { sync(actions.dropNetwork, id); },
    clearNetworksSync: () => { sync(actions.clearNetworks); },
    runQuerySync: (bytes) => nonEmpty(sync(actions.query, 0, 0, bytes)),
    hasFootTileSync: (x, y) => okay(sync(actions.hasTile, x, y)),
    loadFootTileSync: (x, y, bytes) => okay(sync(actions.loadTile, x, y, bytes)),
    clearFootTilesSync: () => { sync(actions.clearTiles); },
    routeFootSync: (bytes) => nonEmpty(sync(actions.route, 0, 0, bytes)),
    invokeSync: (cmd, bytes) => nonEmpty(sync(actions.invoke, cmd, 0, bytes)),
    hasNetwork: async (id) => okay(await run(actions.hasNetwork, id)),
    loadNetwork: async (id, bytes) => okay(await run(actions.loadNetwork, id, 0, bytes)),
    dropNetwork: async (id) => { await run(actions.dropNetwork, id); },
    clearNetworks: async () => { await run(actions.clearNetworks); },
    runQuery: async (bytes) => nonEmpty(await run(actions.query, 0, 0, bytes)),
    hasFootTile: async (x, y) => okay(await run(actions.hasTile, x, y)),
    loadFootTile: async (x, y, bytes) => {
      const loaded = okay(await run(actions.loadTile, x, y, bytes));
      if (loaded) {
        try {
          await OfflineFiles.mkdir(tileDirectory, true);
          await OfflineFiles.write(tileCachePath(x, y), asArrayBuffer(bytes), false);
        } catch {
          // Kafel jest już dostępny w pamięci, nawet jeśli zapis na dysku zawiedzie.
        }
      }
      return loaded;
    },
    loadFootTileFromPack: loadTileFromPack,
    clearFootTiles: async () => { await run(actions.clearTiles); },
    routeFoot: async (bytes) => nonEmpty(await run(actions.route, 0, 0, bytes)),
    invoke: async (cmd, bytes) => nonEmpty(await run(actions.invoke, cmd, 0, bytes)),
    decompressGzipFile: (from, to) => OfflineFiles.gunzip(from, to).catch(() => false),
  });
}
