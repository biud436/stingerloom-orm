/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The part of a SQLite database handle the ORM uses.
 *
 * better-sqlite3's `Database` has this shape already. A database opened with
 * `sqliteModule: "node:sqlite"` is wrapped in {@link NodeSqliteHandle}, which
 * maps Node's built-in `DatabaseSync` onto it, so the connector, the
 * transaction gate and the query paths work the same on both modules.
 */
export interface SqliteHandle {
  /** False once the database is closed. */
  readonly open: boolean;
  prepare(sql: string): SqliteStatementHandle;
  /** Runs one or more statements that return no rows. */
  exec(sql: string): unknown;
  /** Registers a scalar SQL function. */
  function(
    name: string,
    options: { deterministic?: boolean },
    fn: (...args: any[]) => unknown,
  ): unknown;
  close(): unknown;
}

/** The part of a prepared statement the ORM uses. */
export interface SqliteStatementHandle {
  /** True when the statement returns rows (SELECT, RETURNING, some PRAGMAs). */
  readonly reader: boolean;
  all(...params: any[]): any[];
  run(...params: any[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  /** Result columns with their declared type (`null` for an expression). */
  columns(): Array<{ name: string; type: string | null }>;
  /** Reads every integer as a BigInt when `true`. */
  safeIntegers(toggle?: boolean): unknown;
  /** Returns each row as an array instead of an object when `true`. */
  raw(toggle?: boolean): unknown;
}
