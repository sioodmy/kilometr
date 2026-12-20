import { NitroSQLite, open, type Connection, type ExecuteAsyncQuery, type SQLiteValue } from 'nitro-sqlite';
import { OfflineFiles } from 'app-offlinefiles';
import { asArrayBuffer, documentDirectory } from './files';

const LOCATION = 'SQLite';
export const defaultDatabaseDirectory = `${documentDirectory}${LOCATION}`;
export type SQLiteVariadicBindParams = (SQLiteValue | Uint8Array)[];
export type SQLiteRunResult = { changes: number; lastInsertRowId: number };

function* statements(script: string): Generator<string> {
  const tokens = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|;/g;
  let start = 0;
  for (const token of script.matchAll(tokens)) {
    if (token[0] !== ';') continue;
    const sql = script.slice(start, token.index).trim();
    if (sql) yield sql;
    start = token.index + 1;
  }
  const last = script.slice(start).trim();
  if (last) yield last;
}

function bindings(params: SQLiteVariadicBindParams): SQLiteValue[] {
  return params.map((value) => value instanceof Uint8Array ? asArrayBuffer(value) : value);
}

export class SQLiteDatabase {
  constructor(
    private connection: Connection,
    private readonly name: string,
    private readonly transactionQuery?: ExecuteAsyncQuery,
    private readonly temporary = false,
  ) {}

  private get query(): ExecuteAsyncQuery {
    return this.transactionQuery ?? this.connection.executeAsync;
  }

  async getAllAsync<T>(sql: string, ...params: SQLiteVariadicBindParams): Promise<T[]> {
    const result = await this.query(sql, bindings(params));
    return result.results as unknown as T[];
  }

  async getFirstAsync<T>(sql: string, ...params: SQLiteVariadicBindParams): Promise<T | null> {
    return (await this.getAllAsync<T>(sql, ...params))[0] ?? null;
  }

  async runAsync(sql: string, ...params: SQLiteVariadicBindParams): Promise<SQLiteRunResult> {
    const result = await this.query(sql, bindings(params));
    return { changes: result.rowsAffected, lastInsertRowId: result.insertId ?? 0 };
  }

  async execAsync(sql: string): Promise<void> {
    for (const statement of statements(sql)) await this.query(statement);
  }

  async withTransactionAsync(task: (tx: SQLiteDatabase) => Promise<void>): Promise<void> {
    await this.connection.transaction((tx) => task(new SQLiteDatabase(this.connection, this.name, tx.executeAsync)));
  }

  async closeAsync(): Promise<void> {
    this.connection.close();
    if (this.temporary) await deleteDatabaseAsync(this.name);
  }

  async copyTo(destination: SQLiteDatabase): Promise<void> {
    const temporary = `${defaultDatabaseDirectory}/snapshot-${Date.now()}-${++tempId}.db`;
    const target = `${defaultDatabaseDirectory}/${destination.name}`;
    try {
      await this.query('VACUUM INTO ?', [decodeURIComponent(new URL(temporary).pathname)]);
      await destination.query('PRAGMA wal_checkpoint(TRUNCATE)');
      destination.connection.close();
      try {
        await OfflineFiles.remove(target + '-shm', true);
        await OfflineFiles.remove(target + '-wal', true);
        await OfflineFiles.move(temporary, target);
      } finally {
        destination.connection = open({ name: destination.name, location: LOCATION });
      }
    } finally {
      await OfflineFiles.remove(temporary, true).catch(() => undefined);
    }
  }
}

export async function openDatabaseAsync(name: string, options?: { useNewConnection?: boolean }): Promise<SQLiteDatabase> {
  await OfflineFiles.mkdir(defaultDatabaseDirectory, true);
  const connection = open({
    name,
    location: LOCATION,
    connection: options?.useNewConnection ? 'independent' : 'default',
  });
  return new SQLiteDatabase(connection, name);
}

export async function deleteDatabaseAsync(name: string): Promise<void> {
  NitroSQLite.native.drop(name, LOCATION);
}

let tempId = 0;

export async function deserializeDatabaseAsync(bytes: Uint8Array): Promise<SQLiteDatabase> {
  const name = `temporary-${Date.now()}-${++tempId}.db`;
  await OfflineFiles.mkdir(defaultDatabaseDirectory, true);
  const path = `${defaultDatabaseDirectory}/${name}`;
  await OfflineFiles.write(path, asArrayBuffer(bytes), false);
  try {
    const db = open({ name, location: LOCATION });
    return new SQLiteDatabase(db, name, undefined, true);
  } catch (error) {
    await OfflineFiles.remove(path, true);
    throw error;
  }
}

export async function backupDatabaseAsync(options: {
  sourceDatabase: SQLiteDatabase; destDatabase: SQLiteDatabase;
}): Promise<void> {
  await options.sourceDatabase.copyTo(options.destDatabase);
}
