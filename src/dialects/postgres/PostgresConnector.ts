/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ClientBase, Pool, PoolClient } from "pg";
import { Sql } from "../../utils/sqlTag";
import { Logger } from "../../utils/Logger";
import { stringifyForLog } from "../../utils/stringifyForLog";
import { TRANSACTION_ISOLATION_LEVEL } from "../IsolationLevel";
import { ConnectionNotFound } from "./ConnectionNotFound";
import { PoolNotFound } from "./PoolNotFound";
import { DatabaseClientOptions } from "../../core/DatabaseClientOptions";
import { IConnector } from "../../core/IConnector";
import { IConnection } from "../IConnection";
import { PostgresConnection } from "./PostgresConnection";
import { MetadataContext } from "../../metadata/MetadataContext";
import { validateIsolationLevel } from "../../utils/validateIsolationLevel";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { DbVersion, detectDbVersion } from "../DbVersion";
import { isValidPgIdentifier } from "./pgIdentifier";
import { toConstraintViolation } from "../constraintViolation";
import { commitFailure, transactionRolledBack } from "../rollbackFailure";
import {
  postgresTimezoneStatement,
  requireConnectionTimezone,
} from "../connectionTimezone";
import { createConnectionErrorReporter } from "../connectionErrorReporter";

/**
 * Pool options that run `statement` on each new client before the pool
 * hands it out. The caller's first query never queues behind it, and if it
 * fails the pool discards the client and the caller's acquire fails with
 * the error — no query runs on a half-prepared client.
 *
 * pg-pool 3.13+ (pg 8.20+) waits for `onConnect`; older versions ignore it
 * and wait for `verify` instead. A client `onConnect` prepared skips
 * `verify`, so the statement runs once on either.
 */
function runOnEachNewClient(statement: string) {
  const prepared = new WeakSet<ClientBase>();
  const prepare = async (client: ClientBase): Promise<void> => {
    if (prepared.has(client)) return;
    await client.query(statement);
    prepared.add(client);
  };
  return {
    onConnect: prepare,
    verify: (client: ClientBase, done: (error?: Error) => void): void => {
      prepare(client).then(() => done(), done);
    },
  };
}

export class PostgresConnector extends IConnector {
  pool?: Pool;
  private isDebug = false;
  private schema = "public";
  private tenantStrategy: DatabaseClientOptions["tenantStrategy"];
  private validateOnBorrow = false;
  private readonly logger = new Logger("PostgresConnector");
  private _dbVersion: DbVersion = DbVersion.UNKNOWN;
  private poolSize: number | undefined;
  private warnedInvalidTenantIds = new Set<string>();

  private static readonly ISOLATION_LEVEL_SQL: Record<string, string> = {
    "READ UNCOMMITTED": "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
    "READ COMMITTED": "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    "REPEATABLE READ": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
    "SERIALIZABLE": "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
  };

  /**
   * Validates a PostgreSQL identifier (only alphanumerics, underscores, and dollar signs are allowed).
   * Throws when the name contains invalid characters.
   */
  private static isValidIdentifier(name: string): boolean {
    return isValidPgIdentifier(name);
  }

  private static validateIdentifier(name: string): void {
    if (!PostgresConnector.isValidIdentifier(name)) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `Invalid identifier: "${name}". Only alphanumeric characters, underscores, hyphens, and dollar signs are allowed.`,
        "Use a valid PostgreSQL identifier (alphanumeric + underscore + hyphen)",
      );
    }
  }

  /**
   * Wraps the identifier in double quotes (PostgreSQL standard) and returns it.
   * Any embedded `"` character is escaped as `""`, following the PostgreSQL standard.
   * Also performs strict validation.
   */
  private escapeIdentifier(name: string): string {
    PostgresConnector.validateIdentifier(name);
    return `"${name.replace(/"/g, '""')}"`;
  }

  async connect(options: DatabaseClientOptions): Promise<void> {
    try {
      let PgPool: typeof import("pg").Pool;
      try {
        // import() works in both builds: transpiled to require() in CJS,
        // kept as a real dynamic import in ESM (where require() does not exist).
        const pgModule: any = await import("pg");
        PgPool = (pgModule.default ?? pgModule).Pool;
      } catch {
        throw new OrmError(
          OrmErrorCode.MISSING_DEPENDENCY,
          "The pg package is required.",
          "Run: npm install pg",
        );
      }

      const { host, username, password, database, port, logging, pool: poolOptions } = options;

      this.schema = options.schema ?? "public";
      this.tenantStrategy = options.tenantStrategy;

      // Apply in priority order: pool.max > connectionLimit > default (10)
      const maxConnections = poolOptions?.max ?? options.connectionLimit ?? 10;
      this.poolSize = maxConnections;

      // Convert SSL/TLS options
      const ssl = "ssl" in options ? options.ssl : undefined;
      let sslConfig: any = undefined;
      if (ssl === true) {
        sslConfig = { rejectUnauthorized: true };
      } else if (ssl && typeof ssl === "object") {
        sslConfig = { ...ssl };
      }

      // Every connection the pool opens starts on the configured schema, and
      // in the configured time zone. Both statements go in one round trip.
      const timezone = options.timezone ? requireConnectionTimezone(options.timezone) : null;
      const setSession = [
        `SET search_path TO ${this.escapeIdentifier(this.schema)}`,
        ...(timezone ? [postgresTimezoneStatement(timezone)] : []),
      ].join("; ");

      const pool = new PgPool({
        host,
        user: username,
        password,
        database,
        port,
        max: maxConnections,
        min: poolOptions?.min ?? 0,
        connectionTimeoutMillis: poolOptions?.acquireTimeoutMs ?? 30000,
        idleTimeoutMillis: poolOptions?.idleTimeoutMs ?? 10000,
        ...(sslConfig ? { ssl: sslConfig } : {}),
        ...runOnEachNewClient(setSession),
      });

      // A connection the server closes outside a statement raises "error"
      // on its client — and on the pool too when the client was idle. An
      // "error" event nobody listens to ends the process.
      const reportLostConnection = createConnectionErrorReporter(
        options,
        this.logger,
        "PostgreSQL",
      );
      pool.on("error", (error, client) => reportLostConnection(error, client));
      pool.on("connect", (client) => {
        client.on("error", (error) => reportLostConnection(error, client));
      });

      this.isDebug = !!logging;
      this.validateOnBorrow = poolOptions?.validateOnBorrow ?? false;
      this.pool = pool;

      await this.checkOutOneConnection(pool);

      // Detect the server version (validated `versionOverride` wins).
      this._dbVersion = options.versionOverride
        ? DbVersion.parse(options.versionOverride)
        : await detectDbVersion(
            async () => ((await this.query("SELECT version() as v")) as any[])[0]?.v,
            (message) => this.logger.warn(message),
            "PostgreSQL",
          );
    } catch (e: unknown) {
      if (e instanceof OrmError) throw e;
      throw new OrmError(
        OrmErrorCode.CONNECTION_FAILED,
        `Failed to connect to PostgreSQL. ${e}`,
        "Check that the PostgreSQL server is running and reachable, and that host, port, username, password and database are right",
        { cause: e },
      );
    }
  }

  /**
   * Opens one connection and hands it back, so a server that is down or
   * refuses the login fails connect() — where `retry` retries it — and not
   * every query after it. On failure the pool is ended: a retry builds a
   * new one.
   */
  private async checkOutOneConnection(pool: Pool): Promise<void> {
    try {
      (await pool.connect()).release();
    } catch (e) {
      if (this.pool === pool) this.pool = undefined;
      await pool.end().catch(() => undefined);
      throw e;
    }
  }

  override getVersion(): DbVersion {
    return this._dbVersion;
  }

  override getPoolSize(): number | undefined {
    return this.poolSize;
  }

  /**
   * Acquires a raw client from the pool.
   */
  private async acquireRawConnection(): Promise<PoolClient> {
    if (!this.pool) {
      throw new PoolNotFound();
    }

    return this.pool.connect();
  }

  /**
   * Checks connection liveness with SELECT 1.
   */
  private async pingConnection(client: PoolClient): Promise<boolean> {
    try {
      await client.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Acquires a connection from the pool for transaction processing.
   * When validateOnBorrow is enabled, issues SELECT 1 to confirm liveness
   * and replaces stale connections by discarding them and acquiring a new one.
   */
  async getConnection(): Promise<PoolClient> {
    const client = await this.acquireRawConnection();

    if (!this.validateOnBorrow) {
      return client;
    }

    if (await this.pingConnection(client)) {
      return client;
    }

    // stale connection — destroy and retry once
    client.release(true);

    const retryClient = await this.acquireRawConnection();

    if (await this.pingConnection(retryClient)) {
      return retryClient;
    }

    retryClient.release(true);
    throw new OrmError(
      OrmErrorCode.CONNECTION_FAILED,
      "Connection health check failed after retry",
      "Check that the database server is running and reachable",
    );
  }

  async acquireConnection(): Promise<IConnection<PoolClient>> {
    const raw = await this.getConnection();
    return new PostgresConnection(raw);
  }

  async runTestSql(): Promise<void> {
    if (!this.pool) {
      return;
    }

    await this.query("SELECT 1 + 1");
  }

  async query(sql: string, connection?: any): Promise<any>;
  async query<T = any>(sql: Sql, connection?: any): Promise<T>;
  async query<T = any>(rawSql: Sql | string, connection?: any): Promise<T> {
    if (!this.pool) {
      throw new PoolNotFound();
    }

    const client: Pool | PoolClient = connection ?? this.pool;

    if (typeof rawSql === "string") {
      if (this.isDebug) {
        this.logger.info(`Query: ${rawSql}`);
      }

      let result;
      try {
        result = await client.query(rawSql);
      } catch (error) {
        throw toConstraintViolation(error);
      }

      if (connection) {
        return {
          results: result.rows,
          fields: result.fields,
          rowCount: result.rowCount,
          error: null,
        } as T;
      }

      return result.rows as T;
    } else {
      const { sql, values } = rawSql;

      if (this.isDebug) {
        this.logger.info(`Query: ${sql}, # ${stringifyForLog(values)}`);
      }

      // PostgreSQL uses $1, $2 style parameters.
      // sql-template-tag uses ?, so conversion is required.
      let paramIndex = 0;
      const pgSql = sql.replace(/\?/g, () => `$${++paramIndex}`);

      let result;
      try {
        result = await client.query(pgSql, values);
      } catch (error) {
        throw toConstraintViolation(error);
      }

      if (this.isDebug) {
        this.logger.info(`Results: ${stringifyForLog(result.rows)}`);
      }

      if (connection) {
        return {
          results: result.rows,
          fields: result.fields,
          rowCount: result.rowCount,
          error: null,
        } as T;
      }

      return result.rows as T;
    }
  }

  async close(): Promise<void> {
    const pool = this.pool;
    if (!pool) {
      return;
    }

    await pool.end();
    // An ended pool hands out nothing. Dropping it makes a later call fail
    // with PoolNotFound instead of pg's "Cannot use a pool after calling
    // end", and a second close() a no-op instead of "Called end on pool
    // more than once".
    if (this.pool === pool) this.pool = undefined;
  }

  async setTransactionIsolationLevel(
    connection: any,
    level: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    validateIsolationLevel(level);

    const safeSql = PostgresConnector.ISOLATION_LEVEL_SQL[level];
    if (!safeSql) {
      throw new OrmError(
        OrmErrorCode.INVALID_CONFIG,
        `Invalid isolation level: ${level}`,
      );
    }

    const client = connection as PoolClient;
    if (!client) {
      throw new ConnectionNotFound();
    }

    await client.query(safeSql);
  }

  // PostgreSQL default isolation level — skip SET TRANSACTION when it matches (#212)
  async startTransaction(
    connection: any,
    level?: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    const client = connection as PoolClient;
    if (!client) {
      throw new ConnectionNotFound();
    }

    await client.query("BEGIN");

    // No level: the server's default applies, with no extra round trip
    // (#212). A requested level is always sent, even READ COMMITTED — the
    // session's default is whatever the server or a SET SESSION made it.
    if (level !== undefined) {
      await this.setTransactionIsolationLevel(client, level);
    }

    // #213: skip SET LOCAL when the schema is "public", the path every
    // pooled connection already starts on.
    const schema = this.searchPathFor(MetadataContext.getCurrentTenant());
    if (schema !== undefined && schema !== "public") {
      await this.setLocalSearchPath(client, schema);
    }
  }

  /**
   * The schema unqualified names resolve to, inside a transaction, for work
   * done as `tenant`: the tenant's schema, or the configured `schema` for
   * "public". `undefined` when the strategy leaves search_path alone.
   *
   * @internal
   */
  searchPathFor(tenant: string): string | undefined {
    // The "tenant_column" and "database" strategies do not encode the tenant
    // in a schema name, so SET LOCAL search_path would either point PG at a
    // non-existent schema ("tenant_column") or override a per-pool schema
    // that the user already configured ("database").
    if (this.tenantStrategy === "tenant_column" || this.tenantStrategy === "database") {
      return undefined;
    }
    if (tenant === "public") return this.schema;
    // The default search_path strategy treats the active MetadataContext
    // tenant as a PG schema name. When apps open MetadataContext.run()
    // frames with non-schema markers (e.g. a numeric workspace id used
    // purely for app-side context propagation), the SET LOCAL would
    // crash every transaction. Stay on the configured schema and warn once
    // so users who *did* intend schema isolation notice the misconfiguration.
    if (!PostgresConnector.isValidIdentifier(tenant)) {
      if (!this.warnedInvalidTenantIds.has(tenant)) {
        this.warnedInvalidTenantIds.add(tenant);
        this.logger.warn(
          `MetadataContext tenant "${tenant}" is not a valid PostgreSQL ` +
            `identifier — skipping SET LOCAL search_path. If you intended ` +
            `schema-based isolation, set tenantStrategy:"schema_qualified" ` +
            `or use a schema-name tenant marker. If you use MetadataContext ` +
            `only for app-side context, set tenantStrategy:"tenant_column" ` +
            `to silence this warning.`,
        );
      }
      return this.schema;
    }
    return tenant;
  }

  /**
   * Points the open transaction's search_path at `schema` until it ends.
   *
   * @internal
   */
  async setLocalSearchPath(connection: any, schema: string): Promise<void> {
    const client = connection as PoolClient;
    await client.query(`SET LOCAL search_path TO ${this.escapeIdentifier(schema)}`);
  }

  async rollback(connection: any): Promise<void> {
    const client = connection as PoolClient;
    if (!client) {
      throw new ConnectionNotFound();
    }

    try {
      await client.query("ROLLBACK");
      client.release();
    } catch (rollbackError) {
      // ROLLBACK itself failed — txn state unknown, destroy the client
      // so it is not returned to the pool.
      client.release(true);
      throw rollbackError;
    }
  }

  async commit(connection: any): Promise<void> {
    const client = connection as PoolClient;
    if (!client) {
      throw new ConnectionNotFound();
    }

    let ended: { command?: string } | undefined;
    try {
      ended = await client.query("COMMIT");
      client.release();
    } catch (commitError) {
      try {
        await client.query("ROLLBACK");
        client.release();
      } catch {
        // Recovery ROLLBACK also failed — destructively release exactly once
        client.release(true);
      }
      // A deferred constraint is checked at COMMIT. A lost connection
      // leaves the outcome unknown unless COMMIT was never sent.
      throw toConstraintViolation(commitFailure(commitError));
    }
    // PostgreSQL answers the COMMIT of a transaction in which a statement
    // failed with a ROLLBACK, and with no error.
    if (ended?.command === "ROLLBACK") throw transactionRolledBack(undefined);
  }
}
