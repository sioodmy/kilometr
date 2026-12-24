import {
  BinaryReader,
  BinaryWriter,
  CMD_ADDRESSES,
  invokeRustAsync,
} from '../../modules/kilometr-raptor';
import type { Suggestion } from '../types/models';
import { getActiveCityIdSync } from './cityStore';
import { openGtfsDbHandle, type GtfsDbHandle } from './gtfsDatabase';

interface AddressRow {
  rowid: number;
  osm_id: string;
  street: string;
  house: string;
  locality: string;
  lat: number;
  lon: number;
  stop_m?: number | null;
  stop_w?: number | null;
}

/** u32::MAX w Rust: brak kolumny stop_m (stara baza) → kara wyłączona. */
const STOP_M_UNKNOWN = 4294967295;
const ADDRESS_BATCH_SIZE = 5000;

/** Opcjonalne kolumny adresów; stop_m/stop_w tylko w bazach z nowego buildu. */
async function addressColumns(db: Database): Promise<{ stopCol: string; weightCol: string }> {
  try {
    const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(addresses)');
    const has = (name: string) => cols.some((col) => col.name === name);
    return { stopCol: has('stop_m') ? ', stop_m' : '', weightCol: has('stop_w') ? ', stop_w' : '' };
  } catch {
    return { stopCol: '', weightCol: '' };
  }
}

type Database = GtfsDbHandle;
let readyDb: Database | null = null;
let readyCityId: string | null = null;
let addressCount = 0;
let loading: { db: Database; promise: Promise<boolean> } | null = null;
let generation = 0;
let activeInteractiveCount = 0;
let interactiveWaiters: Array<() => void> = [];

/**
 * Zatrzymuje ładowanie kolejnych paczek adresów (np. 618k wierszy GZM) na czas
 * interaktywnego wyszukiwania przystanków/POI, żeby nie blokować SQLite ani JS threadu.
 */
export function withAddressWarmupYield<T>(task: Promise<T>): Promise<T> {
  activeInteractiveCount++;
  return task.finally(() => {
    activeInteractiveCount = Math.max(0, activeInteractiveCount - 1);
    if (activeInteractiveCount === 0 && interactiveWaiters.length > 0) {
      const waiters = interactiveWaiters;
      interactiveWaiters = [];
      for (const wake of waiters) wake();
    }
  });
}

function waitForInteractiveIdle(): Promise<void> {
  if (activeInteractiveCount === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    interactiveWaiters.push(resolve);
  });
}

export function hasOfflineAddressIndex(): boolean {
  return readyDb !== null && readyCityId === getActiveCityIdSync() && addressCount > 0;
}

async function accepted(writer: BinaryWriter): Promise<boolean> {
  const result = await invokeRustAsync(CMD_ADDRESSES, writer.finish());
  return !!result && result.byteLength === 4 && new BinaryReader(result).u32() === 1;
}

/** Ładuje paczki do Rust raz po otwarciu bazy miasta, bez kopii katalogu w JS. */
export async function warmupAddressIndex(): Promise<boolean> {
  const cityId = getActiveCityIdSync();
  const db = await openGtfsDbHandle();
  if (cityId !== getActiveCityIdSync()) return false;
  if (readyDb === db) return true;
  if (loading?.db === db) return loading.promise;
  const token = ++generation;
  readyDb = null;
  readyCityId = null;
  const current = () => token === generation && cityId === getActiveCityIdSync();
  const promise = (async () => {
    if (!(await accepted(new BinaryWriter().u8Val(0)))) return false;
    const { stopCol, weightCol } = await addressColumns(db);
    if (!current()) return false;
    let after = 0;
    let count = 0;
    while (current()) {
      await waitForInteractiveIdle();
      if (!current()) return false;
      const rows = await db.getAllAsync<AddressRow>(
        `SELECT rowid, osm_id, street, house, locality, lat, lon${stopCol}${weightCol} FROM addresses WHERE rowid > ? ORDER BY rowid LIMIT ${ADDRESS_BATCH_SIZE}`,
        after,
      );
      if (!current()) return false;
      if (!rows.length) break;
      const writer = new BinaryWriter(Math.max(4096, rows.length * 96)).u8Val(1).u32(rows.length);
      for (const row of rows) {
        const stopM =
          stopCol && row.stop_m != null && Number.isFinite(row.stop_m)
            ? Math.max(0, Math.min(65_535, Math.round(row.stop_m)))
            : STOP_M_UNKNOWN;
        const stopW =
          weightCol && row.stop_w != null && Number.isFinite(row.stop_w)
            ? Math.max(0, Math.min(4294967295, Math.round(row.stop_w)))
            : 0;
        writer
          .str(row.osm_id)
          .str(row.street)
          .str(row.house)
          .str(row.locality)
          .f64(row.lat)
          .f64(row.lon)
          .u32(stopM)
          .u32(stopW);
      }
      if (!(await accepted(writer))) return false;
      after = rows[rows.length - 1].rowid;
      count += rows.length;
      if (rows.length === ADDRESS_BATCH_SIZE) {
        // Oddaje kolejkę JS i SQLite między paczkami dużych miast (np. GZM 618k adresów).
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (!current() || db !== (await openGtfsDbHandle()) || !(await accepted(new BinaryWriter().u8Val(2)))) {
      return false;
    }
    readyDb = db;
    readyCityId = cityId;
    addressCount = count;
    return true;
  })();
  loading = { db, promise };
  try {
    return await promise;
  } finally {
    if (loading?.promise === promise) loading = null;
  }
}

/** Dokładne trafienia od razu; `fuzzy` włącza droższy fallback na literówki. */
export async function searchAddresses(
  query: string,
  userLat?: number,
  userLon?: number,
  limit = 16,
  fuzzy = false,
): Promise<Suggestion[]> {
  if (query.trim().length < 2 || limit <= 0) return [];
  const cityId = getActiveCityIdSync();
  if (!(await warmupAddressIndex()) || cityId !== getActiveCityIdSync()) return [];
  const writer = new BinaryWriter()
    .u8Val(3)
    .str(query)
    .u8Val(Number.isFinite(userLat) && Number.isFinite(userLon) ? 1 : 0)
    .f64(userLat ?? 0)
    .f64(userLon ?? 0)
    .u32(Math.min(50, limit))
    .u8Val(fuzzy ? 1 : 0);
  const result = await invokeRustAsync(CMD_ADDRESSES, writer.finish());
  if (!result || result.byteLength < 4) return [];
  const reader = new BinaryReader(result);
  const count = reader.u32();
  const suggestions: Suggestion[] = [];
  for (let i = 0; i < count; i++) {
    const id = reader.str();
    const title = reader.str();
    const locality = reader.str();
    const lat = reader.f64();
    const lon = reader.f64();
    const stopM = reader.u32();
    suggestions.push({
      id: `osm-${id}`,
      title,
      address: locality,
      aliases: locality ? [`${title} ${locality}`] : undefined,
      kind: 'address',
      lat,
      lon,
      stopM: stopM === STOP_M_UNKNOWN ? undefined : stopM,
    });
  }
  return suggestions;
}
