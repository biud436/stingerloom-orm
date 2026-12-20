/* eslint-disable @typescript-eslint/no-explicit-any */
import type Database from "better-sqlite3";
import { Sql } from "../../utils/sqlTag";
import { Logger } from "../../utils/Logger";
import { stringifyForLog } from "../../utils/stringifyForLog";
import { TRANSACTION_ISOLATION_LEVEL } from "../IsolationLevel";
import { ConnectionNotFound } from "./ConnectionNotFound";
import { DatabaseClientOptions } from "../../core/DatabaseClientOptions";
import { IConnector } from "../../core/IConnector";
import { IConnection } from "../IConnection";
import { SqliteConnection } from "./SqliteConnection";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { DbVersion, detectDbVersion } from "../DbVersion";
import { parseInlineFlags } from "../../core/expressions/RegexPattern";
import { planSafeIntegers, normalizeSafeIntegerRows } from "./SqliteSafeIntegers";
import { sanitizeSqliteBindValues } from "./SqliteBindValues";
import { DEFAULT_SQLITE_WAIT_MS, SqliteTransactionGate } from "./SqliteTransactionGate";
import { toConstraintViolation } from "../constraintViolation";
import { SqliteFileLocks, isInMemoryDatabase, lockFilePath } from "./SqliteFileLock";
import type { SqliteHandle, SqliteStatementHandle } from "./SqliteHandle";
import {
  missingNodeSqliteFeatures,
  openNodeSqlite,
  type NodeSqliteModule,
} from "./NodeSqliteHandle";

/** The `timezone` warning is logged once per process. */
let warnedTimezoneIgnored = false;

/**
 * SQLite connector implementation.
 * Wraps synchronous SQLite access behind an async interface. The database is
 * opened with the better-sqlite3 package, or with Node's built-in
 * `node:sqlite` when `sqliteModule: "node:sqlite"` is set.
 *
 * Since SQLite is a file-based database, specify the file path in the database field
 * instead of host/port/username/password. Use ":memory:" to create an in-memory database.
 */

export class SqliteConnector extends IConnector {
  private db?: SqliteHandle;
  /** The `database` option the connection was opened with. */
  private database?: string;
  private sqliteModule?: "better-sqlite3" | "node:sqlite";
  /** Locks held across processes, each in a file beside the database. */
  private readonly fileLocks = new SqliteFileLocks((path) =>
    this.sqliteModule === "node:sqlite"
      ? this.openWithNodeSqlite(path)
      : this.openWithBetterSqlite3(path),
  );
  private isDebug = false;
  private readonly logger = new Logger("SqliteConnector");
  private _dbVersion: DbVersion = DbVersion.UNKNOWN;

  /**
   * Per-database prepared-statement LRU cache. The ORM emits identical
   * parameterized SQL strings over and over (point reads, batch writes), and
   * `db.prepare()` re-parses the SQL each call — a measurable share of
   * per-query CPU. SQLite's prepare_v2 machinery re-compiles a cached
   * statement automatically when the schema changes underneath it, so DDL
   * does not invalidate the cache; a statement whose table was dropped fails
   * on execution with the same error a fresh `prepare()` would raise.
   */
  private readonly stmtCaches = new WeakMap<
    SqliteHandle,
    Map<string, SqliteStatementHandle>
  >();
  private static readonly STMT_CACHE_MAX = 128;

  async connect(options: DatabaseClientOptions): Promise<void> {
    try {
      const { database, logging } = options;
      const sqliteModule =
        options.type === "sqlite" ? options.sqliteModule : undefined;

      if (options.timezone && !warnedTimezoneIgnored) {
        warnedTimezoneIgnored = true;
        this.logger.warn(
          `'timezone' has no effect on SQLite: the ORM stores dates as UTC ISO-8601 text. Remove the option (got "${options.timezone}").`,
        );
      }

      this.db =
        sqliteModule === "node:sqlite"
          ? await this.openWithNodeSqlite(database)
          : await this.openWithBetterSqlite3(database);
      this.database = database;
      this.sqliteModule = sqliteModule;
      this.isDebug = !!logging;
      // Work waits for the one connection while another flow's transaction
      // holds it, as long as a pool waits for a free connection.
      SqliteTransactionGate.of(this.db).waitTimeoutMs =
        options.pool?.acquireTimeoutMs ?? DEFAULT_SQLITE_WAIT_MS;

      // Enable WAL mode for better performance
      this.db.exec("PRAGMA journal_mode = WAL");
      // Enable foreign key constraints
      this.db.exec("PRAGMA foreign_keys = ON");
      // Register the `regexp` UDF so `col REGEXP pattern` (emitted by
      // `ColumnExpression.matches()`) works — better-sqlite3 reserves the
      // operator but ships no engine. SQLite invokes `regexp(pattern, value)`.
      this.registerRegexpFunction();

      // Detect the server version (validated `versionOverride` wins).
      this._dbVersion = options.versionOverride
        ? DbVersion.parse(options.versionOverride)
        : await detectDbVersion(
            async () => ((await this.query("SELECT sqlite_version() as v")) as any[])[0]?.v,
            (message) => this.logger.warn(message),
            "SQLite",
          );
    } catch (e: unknown) {
      if (e instanceof OrmError) throw e;
      throw new OrmError(
        OrmErrorCode.CONNECTION_FAILED,
        `Failed to connect to SQLite. ${e}`,
        "Check that the database path is valid and writable",
        { cause: e },
      );
    }
  }

  /** Opens `database` with the better-sqlite3 package. */
  private async openWithBetterSqlite3(database: string): Promise<SqliteHandle> {
    let DatabaseConstructor: typeof Database;
    try {
      // import() works in both builds: transpiled to require() in CJS,
      // kept as a real dynamic import in ESM (where require() does not exist).
      const imported: any = await import("better-sqlite3");
      DatabaseConstructor = imported.default ?? imported;
    } catch {
      throw new OrmError(
        OrmErrorCode.MISSING_DEPENDENCY,
        "The better-sqlite3 package is required.",
        "Run: npm install better-sqlite3, or set sqliteModule: \"node:sqlite\" to use the SQLite built into Node.js",
      );
    }
    return new DatabaseConstructor(database);
  }

  /**
   * Opens `database` with Node's built-in `node:sqlite`, after checking
   * that this Node.js release has the members the ORM uses.
   */
  private async openWithNodeSqlite(database: string): Promise<SqliteHandle> {
    let sqlite: NodeSqliteModule;
    try {
      // The specifier is a variable because the Node.js type declarations
      // the package builds against predate node:sqlite; NodeSqliteModule
      // declares the members used.
      const specifier = "node:sqlite";
      sqlite = (await import(specifier)) as NodeSqliteModule;
    } catch (e: unknown) {
      throw new OrmError(
        OrmErrorCode.MISSING_DEPENDENCY,
        `sqliteModule "node:sqlite" is not available in Node.js ${process.version}.`,
        "Use Node.js 22.16 or later on the 22 line, or 24 or later. Or install better-sqlite3 and remove sqliteModule.",
        { cause: e },
      );
    }
    const missing = missingNodeSqliteFeatures(sqlite);
    if (missing.length > 0) {
      throw new OrmError(
        OrmErrorCode.MISSING_DEPENDENCY,
        `node:sqlite in Node.js ${process.version} lacks ${missing.join(", ")}, which the ORM uses.`,
        "Use Node.js 22.16 or later on the 22 line, or 24 or later. Or install better-sqlite3 and remove sqliteModule.",
      );
    }
    return openNodeSqlite(sqlite, database);
  }

  /**
   * Register the `regexp(pattern, value)` scalar UDF backing the `REGEXP`
   * operator. The pattern may carry a leading inline-flag group (`"(?i)"`),
   * which {@link parseInlineFlags} maps to JS `RegExp` flags. Compiled
   * patterns are memoized per connection so a `WHERE col REGEXP ?` scan does
   * not recompile the `RegExp` for every row.
   */
  private registerRegexpFunction(): void {
    if (!this.db) return;
    const cache = new Map<string, RegExp>();
    this.db.function(
      "regexp",
      { deterministic: true },
      (pattern: unknown, value: unknown): number => {
        if (value === null || value === undefined) return 0;
        const key = String(pattern);
        let re = cache.get(key);
        if (!re) {
          const { source, jsFlags } = parseInlineFlags(key);
          re = new RegExp(source, jsFlags);
          cache.set(key, re);
        }
        return re.test(String(value)) ? 1 : 0;
      },
    );
  }

  override getVersion(): DbVersion {
    return this._dbVersion;
  }

  /**
   * Since SQLite has no connection pool, returns the database instance itself.
   */
  async getConnection(): Promise<SqliteHandle> {
    if (!this.db) {
      throw new ConnectionNotFound();
    }

    return this.db;
  }

  async acquireConnection(): Promise<IConnection<SqliteHandle>> {
    const raw = await this.getConnection();
    return new SqliteConnection(raw);
  }

  async runTestSql(): Promise<void> {
    if (!this.db) {
      return;
    }

    await this.query("SELECT 1 + 1");
  }

  async query(sql: string, connection?: any): Promise<any>;
  async query<T = any>(sql: Sql, connection?: any): Promise<T>;
  async query<T = any>(rawSql: Sql | string, connection?: any): Promise<T> {
    const db = connection ?? this.db;
    if (!db) {
      throw new ConnectionNotFound();
    }

    if (typeof rawSql === "string") {
      if (this.isDebug) {
        this.logger.info(`Query: ${rawSql}`);
      }

      let raw: any;
      try {
        raw = await this.execute(db, rawSql);
      } catch (error) {
        throw toConstraintViolation(error);
      }
      if (connection) {
        // Mirror PostgresConnector's top-level `rowCount` so EntityManager's
        // affected-rows extraction (`... : queryResult.rowCount ?? 0`) works on
        // SQLite. better-sqlite3 reports write counts via `run().changes`; reads
        // return a row array. `results` keeps the raw shape (changes /
        // lastInsertRowid) for callers that need the inserted row id.
        return {
          results: raw,
          fields: null,
          rowCount: Array.isArray(raw) ? raw.length : (raw?.changes ?? 0),
        } as T;
      }
      return raw as T;
    } else {
      const { sql, values } = rawSql;

      if (this.isDebug) {
        this.logger.info(`Query: ${sql}, # ${stringifyForLog(values)}`);
      }

      let raw: any;
      try {
        raw = await this.execute(db, sql, values);
      } catch (error) {
        throw toConstraintViolation(error);
      }
      if (connection) {
        // Mirror PostgresConnector's top-level `rowCount` so EntityManager's
        // affected-rows extraction (`... : queryResult.rowCount ?? 0`) works on
        // SQLite. better-sqlite3 reports write counts via `run().changes`; reads
        // return a row array. `results` keeps the raw shape (changes /
        // lastInsertRowid) for callers that need the inserted row id.
        return {
          results: raw,
          fields: null,
          rowCount: Array.isArray(raw) ? raw.length : (raw?.changes ?? 0),
        } as T;
      }
      return raw as T;
    }
  }

  /**
   * Sanitize bind values for better-sqlite3 (booleans, Dates, undefined) and
   * reject arrays. See {@link sanitizeSqliteBindValues}.
   */
  private sanitizeValues(values?: any[]): any[] | undefined {
    return sanitizeSqliteBindValues(values);
  }

  /**
   * Returns a prepared statement for `sql`, reusing a cached one when
   * available. Entries are evicted least-recently-used beyond
   * {@link STMT_CACHE_MAX} so uniquely-named DDL (e.g. per-test tables)
   * cannot grow the cache without bound.
   */
  private prepareCached(
    db: SqliteHandle,
    sql: string,
  ): SqliteStatementHandle {
    let cache = this.stmtCaches.get(db);
    if (!cache) {
      cache = new Map();
      this.stmtCaches.set(db, cache);
    }

    let stmt = cache.get(sql);
    if (stmt) {
      // Refresh recency: Map iteration order doubles as the LRU order.
      cache.delete(sql);
      cache.set(sql, stmt);
      return stmt;
    }

    stmt = db.prepare(sql);
    cache.set(sql, stmt);
    if (cache.size > SqliteConnector.STMT_CACHE_MAX) {
      cache.delete(cache.keys().next().value!);
    }
    return stmt;
  }

  /**
   * Runs the statement on `db` now, or in its turn when another flow's
   * transaction holds the connection (see {@link SqliteTransactionGate}).
   */
  private execute(db: SqliteHandle, sql: string, values?: any[]): any {
    return SqliteTransactionGate.of(db).run(() => this.executeRaw(db, sql, values));
  }

  private executeRaw(db: SqliteHandle, sql: string, values?: any[]): any {
    const sanitized = this.sanitizeValues(values);
    const stmt = this.prepareCached(db, sql);

    // better-sqlite3 exposes `Statement.reader: boolean` — true iff the
    // statement returns rows. Branch on that flag instead of parsing SQL
    // text, which misclassifies leading comments and CTE-prefixed writes
    // (#287).
    if (stmt.reader) {
      // Statements projecting BIGINT / expression columns read integers as
      // BigInt so values beyond ±2^53 survive; the plan is decided once per
      // cached statement (see SqliteSafeIntegers).
      const plan = planSafeIntegers(stmt);
      const rows =
        sanitized && sanitized.length > 0
          ? stmt.all(...sanitized)
          : stmt.all();
      return plan ? normalizeSafeIntegerRows(rows, plan) : rows;
    }

    return sanitized && sanitized.length > 0
      ? stmt.run(...sanitized)
      : stmt.run();
  }

  async close(): Promise<void> {
    this.fileLocks.releaseAll();
    if (!this.db) {
      return;
    }

    this.db.close();
    this.db = undefined;
  }

  /**
   * Takes lock `lockId` for every process using this database file, waiting
   * up to `timeoutMs` (0 tries once). False when another holder still has it
   * then. An in-memory database is open in this process only, so its lock is
   * always granted.
   */
  async acquireFileLock(lockId: string, timeoutMs: number): Promise<boolean> {
    if (this.database === undefined || isInMemoryDatabase(this.database)) return true;
    return this.fileLocks.acquire(lockFilePath(this.database, lockId), lockId, timeoutMs);
  }

  /** Releases lock `lockId` taken with {@link acquireFileLock}. */
  async releaseFileLock(lockId: string): Promise<void> {
    this.fileLocks.release(lockId);
  }

  async setTransactionIsolationLevel(
    _connection: any,
    _level: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    // SQLite does not support setting transaction isolation levels.
    // SQLite natively provides SERIALIZABLE isolation.
  }

  async startTransaction(
    connection: any,
    _level?: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    const db = connection as SqliteHandle;
    if (!db) {
      throw new ConnectionNotFound();
    }

    db.exec("BEGIN");
  }

  async rollback(connection: any): Promise<void> {
    const db = connection as SqliteHandle;
    if (!db) {
      throw new ConnectionNotFound();
    }

    db.exec("ROLLBACK");
  }

  async commit(connection: any): Promise<void> {
    const db = connection as SqliteHandle;
    if (!db) {
      throw new ConnectionNotFound();
    }

    try {
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      // A deferred foreign key is checked at COMMIT.
      throw toConstraintViolation(error);
    }
  }
}
