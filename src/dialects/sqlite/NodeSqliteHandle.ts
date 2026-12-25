/* eslint-disable @typescript-eslint/no-explicit-any */
import type { SqliteHandle, SqliteStatementHandle } from "./SqliteHandle";

/** The members of `node:sqlite`'s `DatabaseSync` the adapter calls. */
export interface DatabaseSyncLike {
  prepare(sql: string): StatementSyncLike;
  exec(sql: string): void;
  function(
    name: string,
    options: { deterministic?: boolean },
    fn: (...args: any[]) => unknown,
  ): void;
  close(): void;
}

/** The members of `node:sqlite`'s `StatementSync` the adapter calls. */
export interface StatementSyncLike {
  all(...params: any[]): any[];
  run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  columns(): Array<{ name: string; type: string | null }>;
  setReadBigInts(enabled: boolean): void;
  setReturnArrays(enabled: boolean): void;
}

/** The `node:sqlite` module, as far as opening a database goes. */
export interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { timeout?: number },
  ) => DatabaseSyncLike;
  StatementSync?: { prototype: object };
}

/**
 * Lock wait for a database opened with `node:sqlite`, in milliseconds.
 *
 * `DatabaseSync` waits 0 ms by default, so a statement that meets another
 * process's lock fails at once. better-sqlite3 waits 5 seconds; the same
 * wait keeps the two modules alike.
 */
export const NODE_SQLITE_BUSY_TIMEOUT_MS = 5_000;

/**
 * Names of SQLite result codes, as better-sqlite3 reports them in `code`.
 *
 * `node:sqlite` reports `code: "ERR_SQLITE_ERROR"` with the number in
 * `errcode`. The ORM matches SQLite errors by these names (unique and
 * foreign key violations, a busy database), so the adapter writes the name
 * into `code`. Extended codes not listed fall back to their primary code.
 */
const SQLITE_RESULT_CODES: Record<number, string> = {
  1: "SQLITE_ERROR",
  2: "SQLITE_INTERNAL",
  3: "SQLITE_PERM",
  4: "SQLITE_ABORT",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM",
  8: "SQLITE_READONLY",
  9: "SQLITE_INTERRUPT",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  12: "SQLITE_NOTFOUND",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  15: "SQLITE_PROTOCOL",
  16: "SQLITE_EMPTY",
  17: "SQLITE_SCHEMA",
  18: "SQLITE_TOOBIG",
  19: "SQLITE_CONSTRAINT",
  20: "SQLITE_MISMATCH",
  21: "SQLITE_MISUSE",
  22: "SQLITE_NOLFS",
  23: "SQLITE_AUTH",
  24: "SQLITE_FORMAT",
  25: "SQLITE_RANGE",
  26: "SQLITE_NOTADB",
  27: "SQLITE_NOTICE",
  28: "SQLITE_WARNING",
  261: "SQLITE_BUSY_RECOVERY",
  262: "SQLITE_LOCKED_SHAREDCACHE",
  264: "SQLITE_READONLY_RECOVERY",
  275: "SQLITE_CONSTRAINT_CHECK",
  517: "SQLITE_BUSY_SNAPSHOT",
  520: "SQLITE_READONLY_CANTLOCK",
  531: "SQLITE_CONSTRAINT_COMMITHOOK",
  773: "SQLITE_BUSY_TIMEOUT",
  776: "SQLITE_READONLY_ROLLBACK",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  1811: "SQLITE_CONSTRAINT_TRIGGER",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  2323: "SQLITE_CONSTRAINT_VTAB",
  2579: "SQLITE_CONSTRAINT_ROWID",
  2835: "SQLITE_CONSTRAINT_PINNED",
  3091: "SQLITE_CONSTRAINT_DATATYPE",
};

/**
 * Writes the SQLite result code name into `code` of an error `node:sqlite`
 * threw for a failed statement. Errors without a numeric `errcode` (a bad
 * argument, a closed database) are returned unchanged.
 */
export function withSqliteResultCode(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return error;
  const e = error as { code?: unknown; errcode?: unknown };
  if (typeof e.errcode !== "number") return error;
  const name =
    SQLITE_RESULT_CODES[e.errcode] ?? SQLITE_RESULT_CODES[e.errcode & 0xff];
  if (name) e.code = name;
  return error;
}

function translated<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw withSqliteResultCode(error);
  }
}

/**
 * A BLOB as better-sqlite3 returns it. `node:sqlite` returns a `Uint8Array`,
 * which entity hydration does not copy as it does a `Buffer`: the property
 * came out as an empty array.
 */
function toBuffer(value: unknown): unknown {
  return ArrayBuffer.isView(value) && !Buffer.isBuffer(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : value;
}

/**
 * `node:sqlite` returns rows as objects without a prototype, so
 * `row.hasOwnProperty()` and similar calls would fail. better-sqlite3 rows
 * are plain objects; copying keeps both modules' rows alike.
 */
function toPlainRow(row: any): any {
  const plain = Object.getPrototypeOf(row) === null ? Object.assign({}, row) : row;
  for (const key in plain) {
    if (typeof plain[key] === "object") plain[key] = toBuffer(plain[key]);
  }
  return plain;
}

/** A `node:sqlite` statement with the better-sqlite3 members the ORM uses. */
class NodeSqliteStatement implements SqliteStatementHandle {
  private returnsArrays = false;
  private isReader?: boolean;

  constructor(private readonly stmt: StatementSyncLike) {}

  get reader(): boolean {
    this.isReader ??= this.stmt.columns().length > 0;
    return this.isReader;
  }

  all(...params: any[]): any[] {
    const rows = translated(() => this.stmt.all(...params));
    return this.returnsArrays
      ? rows.map((row: unknown[]) => row.map(toBuffer))
      : rows.map(toPlainRow);
  }

  run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    const result = translated(() => this.stmt.run(...params));
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  columns(): Array<{ name: string; type: string | null }> {
    return this.stmt
      .columns()
      .map((column) => ({ name: column.name, type: column.type ?? null }));
  }

  safeIntegers(toggle = true): this {
    this.stmt.setReadBigInts(toggle);
    return this;
  }

  raw(toggle = true): this {
    this.stmt.setReturnArrays(toggle);
    this.returnsArrays = toggle;
    return this;
  }
}

/**
 * A database opened with `node:sqlite`, with the better-sqlite3 members the
 * ORM uses (see {@link SqliteHandle}).
 */
export class NodeSqliteHandle implements SqliteHandle {
  private closed = false;

  constructor(private readonly db: DatabaseSyncLike) {}

  get open(): boolean {
    return !this.closed;
  }

  prepare(sql: string): SqliteStatementHandle {
    return new NodeSqliteStatement(translated(() => this.db.prepare(sql)));
  }

  exec(sql: string): this {
    translated(() => this.db.exec(sql));
    return this;
  }

  function(
    name: string,
    options: { deterministic?: boolean },
    fn: (...args: any[]) => unknown,
  ): this {
    this.db.function(name, options, fn);
    return this;
  }

  close(): this {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
    return this;
  }
}

/**
 * The `node:sqlite` members the ORM needs that not every Node.js release
 * has: `StatementSync.columns()` and `setReturnArrays()` arrived in 22.16
 * and 24.0 (23.x has no `setReturnArrays()`). Returns the missing names.
 */
export function missingNodeSqliteFeatures(sqlite: NodeSqliteModule): string[] {
  const proto = (sqlite.StatementSync?.prototype ?? {}) as Record<string, unknown>;
  const missing: string[] = [];
  for (const name of ["columns", "setReturnArrays", "setReadBigInts"]) {
    if (typeof proto[name] !== "function") missing.push(`StatementSync.${name}()`);
  }
  return missing;
}

/** Opens `path` with `node:sqlite`. */
export function openNodeSqlite(sqlite: NodeSqliteModule, path: string): NodeSqliteHandle {
  const db = translated(
    () => new sqlite.DatabaseSync(path, { timeout: NODE_SQLITE_BUSY_TIMEOUT_MS }),
  );
  return new NodeSqliteHandle(db);
}
