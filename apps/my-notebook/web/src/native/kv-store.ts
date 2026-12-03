/*
 * Key-value storage on native SQLite (NativeKit.sqlite -> Capacitor SQLite).
 * Replaces the IndexedDB stores the notebook used for its settings, sync
 * state and key metadata. Each store is a table in the "my_notebook" native
 * database.
 */
import type { IKVStore } from "../interfaces/key-value";
import { getNativeKit } from "./bridge";
import { decodeValue, encodeValue } from "./codec";

const DATABASE = "my_notebook";
const ready = new Map<string, Promise<void>>();

function table(name: string) {
  return `kv_${name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

function nk() {
  const kit = getNativeKit();
  if (!kit?.sqlite) throw new Error("Native storage is not available.");
  return kit;
}

async function ensure(name: string) {
  let promise = ready.get(name);
  if (!promise) {
    const created: Promise<void> = nk()
      .sqlite.execute(
        DATABASE,
        `CREATE TABLE IF NOT EXISTS ${table(name)} (k TEXT PRIMARY KEY NOT NULL, v TEXT);`,
        false
      )
      .then(() => undefined);
    created.catch(() => ready.delete(name));
    ready.set(name, created);
    promise = created;
  }
  return promise;
}

function rows(result: unknown): Array<{ k: string; v: string | null }> {
  const values = (result as { values?: unknown[] })?.values;
  return Array.isArray(values)
    ? (values as Array<{ k: string; v: string | null }>).filter(
        (row) => row && typeof row === "object" && "k" in row
      )
    : [];
}

export class NativeKVStore implements IKVStore {
  private readonly table: string;
  constructor(private readonly name: string) {
    this.table = table(name);
  }

  private async q(sql: string, values: unknown[] = []) {
    await ensure(this.name);
    return rows(await nk().sqlite.query(DATABASE, sql, values));
  }

  private async run(sql: string, values: unknown[] = []) {
    await ensure(this.name);
    await nk().sqlite.run(DATABASE, sql, values, false);
  }

  async get<T>(key: string): Promise<T | undefined> {
    const [row] = await this.q(`SELECT k, v FROM ${this.table} WHERE k = ?`, [
      key
    ]);
    return row ? decodeValue<T>(row.v) : undefined;
  }

  async getMany<T>(keys: string[]): Promise<[string, T][]> {
    if (!keys.length) return [];
    const marks = keys.map(() => "?").join(",");
    const found = new Map(
      (
        await this.q(`SELECT k, v FROM ${this.table} WHERE k IN (${marks})`, keys)
      ).map((row) => [row.k, row.v])
    );
    return keys
      .filter((key) => found.has(key))
      .map((key) => [key, decodeValue<T>(found.get(key)) as T]);
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.run(
      `INSERT OR REPLACE INTO ${this.table} (k, v) VALUES (?, ?)`,
      [key, encodeValue(value)]
    );
  }

  async setMany(entries: [string, unknown][]): Promise<void> {
    for (const [key, value] of entries) await this.set(key, value);
  }

  async delete(key: string): Promise<void> {
    await this.run(`DELETE FROM ${this.table} WHERE k = ?`, [key]);
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (const key of keys) await this.delete(key);
  }

  async keys(): Promise<string[]> {
    return (await this.q(`SELECT k FROM ${this.table}`)).map((row) => row.k);
  }

  async entries<T>(): Promise<[string, T][]> {
    return (await this.q(`SELECT k, v FROM ${this.table}`)).map((row) => [
      row.k,
      decodeValue<T>(row.v) as T
    ]);
  }

  async values<T>(): Promise<T[]> {
    return (await this.entries<T>()).map(([, value]) => value);
  }

  async clear(): Promise<void> {
    await this.run(`DELETE FROM ${this.table}`);
  }
}

export function canUseNativeKV() {
  return !!getNativeKit()?.sqlite;
}
