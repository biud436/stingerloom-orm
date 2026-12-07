/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool, PoolConnection } from "mysql2";
import sql, { Sql } from "../../utils/sqlTag";
import { Logger } from "../../utils/Logger";
import { stringifyForLog } from "../../utils/stringifyForLog";
import { Connection } from "./Connection";
import { TRANSACTION_ISOLATION_LEVEL } from "../IsolationLevel";
import { ConnectionNotFound } from "./ConnectionNotFound";
import { PoolNotFound } from "./PoolNotFound";
import { DatabaseClientOptions } from "../../core/DatabaseClientOptions";
import { IConnector } from "../../core/IConnector";
import { IConnection } from "../IConnection";
import { MysqlConnection } from "./MysqlConnection";
import { validateIsolationLevel } from "../../utils/validateIsolationLevel";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { DbVersion, detectDbVersion } from "../DbVersion";
import { toConstraintViolation } from "../constraintViolation";
import { commitFailure } from "../rollbackFailure";
import { createConnectionErrorReporter } from "../connectionErrorReporter";
import { mySqlTimezoneSettings, requireConnectionTimezone } from "../connectionTimezone";
export type AnyEntity = any;
export type IDatabaseType = "mysql" | "mariadb" | "postgres" | "sqlite";

export class MySqlConnector extends IConnector {
  pool?: Pool;
  private isDebug = false;
  private validateOnBorrow = false;
  private readonly logger = new Logger("MySqlConnector");
  private _dbVersion: DbVersion = DbVersion.UNKNOWN;
  private poolSize: number | undefined;
  /** Session setup still running on a new connection, until a checkout awaits it. */
  private readonly sessionReady = new WeakMap<PoolConnection, Promise<void>>();

  async connect(options: DatabaseClientOptions): Promise<void> {
    try {
      let mysql: typeof import("mysql2");
      try {
        // import() works in both builds: transpiled to require() in CJS,
        // kept as a real dynamic import in ESM (where require() does not exist).
        const mysqlModule: any = await import("mysql2");
        mysql = mysqlModule.default ?? mysqlModule;
      } catch {
        throw new OrmError(
          OrmErrorCode.MISSING_DEPENDENCY,
          "The mysql2 package is required.",
          "Run: npm install mysql2",
        );
      }

      const {
        host,
        username,
        password,
        database,
        port,
        datesStrings,
        connectionLimit,
        charset,
        logging,
        pool: poolOptions,
      } = options;

      // Apply in priority order: pool.max > connectionLimit > default (10)
      const maxConnections = poolOptions?.max ?? connectionLimit ?? 10;
      this.poolSize = maxConnections;

      // Convert SSL/TLS options
      const ssl = "ssl" in options ? options.ssl : undefined;
      let sslConfig: any = undefined;
      if (ssl === true) {
        sslConfig = { rejectUnauthorized: true };
      } else if (ssl && typeof ssl === "object") {
        sslConfig = { ...ssl };
      }

      const timezone = options.timezone
        ? mySqlTimezoneSettings(requireConnectionTimezone(options.timezone))
        : null;

      // Passed only when set: mysql2 before 3.26 warns about either key.
      const publicKey =
        options.type === "sqlite"
          ? {}
          : {
              ...(options.allowPublicKeyRetrieval !== undefined
                ? { allowPublicKeyRetrieval: options.allowPublicKeyRetrieval }
                : {}),
              ...(options.serverPublicKey !== undefined
                ? { serverPublicKey: options.serverPublicKey }
                : {}),
            };

      const pool = mysql.createPool({
        host,
        user: username,
        password,
        database,
        port,
        dateStrings: datesStrings,
        ...(timezone ? { timezone: timezone.driverTimezone } : {}),
        // BIGINT beyond ±2^53 arrives as a decimal string instead of a
        // rounded number; in-range values stay numbers (bigNumberStrings off).
        supportBigNumbers: true,
        connectionLimit: maxConnections,
        charset: charset ?? "utf8mb4",
        ...(sslConfig ? { ssl: sslConfig } : {}),
        ...publicKey,
      });

      // mysql2 drops a pooled connection the server closes without telling
      // anyone; report it the way the PostgreSQL connector does.
      const reportLostConnection = createConnectionErrorReporter(
        options,
        this.logger,
        "MySQL",
      );
      pool.on("connection", (connection) => {
        connection.on("error", (error) => reportLostConnection(error, connection));
        if (timezone) this.setSessionTimezone(connection, timezone.statement);
      });

      this.isDebug = !!logging;
      this.validateOnBorrow = poolOptions?.validateOnBorrow ?? false;

      this.pool = pool;

      await this.checkOutOneConnection(pool);

      // Detect the server version (validated `versionOverride` wins).
      this._dbVersion = options.versionOverride
        ? DbVersion.parse(options.versionOverride)
        : await detectDbVersion(
            async () => ((await this.query("SELECT VERSION() as v")) as any[])[0]?.v,
            (message) => this.logger.warn(message),
            "MySQL",
          );

      const serverVersion = this._dbVersion.raw;
      if (
        options.type === "mysql" &&
        DbVersion.isMariaDb(serverVersion) &&
        !warnedMariaDbAsMySql.has(serverVersion)
      ) {
        warnedMariaDbAsMySql.add(serverVersion);
        this.logger.warn(mariaDbDeclaredAsMySqlWarning(serverVersion));
      }
    } catch (e: unknown) {
      if (e instanceof OrmError) throw e;
      throw new OrmError(
        OrmErrorCode.CONNECTION_FAILED,
        `Failed to connect to MySQL. ${e}`,
        "Check that the MySQL server is running and reachable, and that host, port, username, password and database are right",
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
      (await this.acquireRawConnection()).release();
    } catch (e) {
      if (this.pool === pool) this.pool = undefined;
      await new Promise<void>((resolve) => pool.end(() => resolve()));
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
   * Sets a new connection's session `time_zone`. mysql2 emits "connection"
   * before it hands the connection to anyone, so the statement is queued
   * ahead of every query that connection runs. A connection the statement
   * fails on is destroyed, so no query runs in the server's zone instead; a
   * checkout waiting for it fails with the statement's error.
   */
  private setSessionTimezone(connection: PoolConnection, statement: string): void {
    const ready = new Promise<void>((resolve, reject) => {
      connection.query(statement, (error) => {
        if (!error) return resolve();
        this.logger.error(`Could not set the session time zone (${statement}): ${error.message}`);
        connection.destroy();
        reject(error);
      });
    });
    // A pooled query does not wait on this promise; checkouts do.
    ready.catch(() => undefined);
    this.sessionReady.set(connection, ready);
  }

  /**
   * Acquires a raw connection from the pool, once its session setup has run.
   */
  private acquireRawConnection(): Promise<PoolConnection> {
    if (!this.pool) {
      throw new PoolNotFound();
    }

    return new Promise<PoolConnection>((resolve, reject) => {
      this.pool?.getConnection((error, connection) => {
        if (error) {
          return reject(error);
        }

        resolve(connection);
      });
    }).then(async (connection) => {
      const ready = this.sessionReady.get(connection);
      if (ready) {
        await ready;
        this.sessionReady.delete(connection);
      }
      return connection;
    });
  }

  /**
   * Checks connection liveness using the native mysql2 COM_PING.
   */
  private pingConnection(connection: PoolConnection): Promise<boolean> {
    return new Promise((resolve) => {
      connection.ping((err) => {
        resolve(!err);
      });
    });
  }

  /**
   * Acquires a connection from the pool for transaction processing.
   * When validateOnBorrow is enabled, pings the connection to confirm liveness
   * and replaces stale connections by discarding them and acquiring a new one.
   */
  async getConnection(): Promise<PoolConnection> {
    const conn = await this.acquireRawConnection();

    if (!this.validateOnBorrow) {
      return conn;
    }

    if (await this.pingConnection(conn)) {
      return conn;
    }

    // stale connection — destroy and retry once
    conn.destroy();

    const retryConn = await this.acquireRawConnection();

    if (await this.pingConnection(retryConn)) {
      return retryConn;
    }

    retryConn.destroy();
    throw new OrmError(
      OrmErrorCode.CONNECTION_FAILED,
      "Connection health check failed after retry",
      "Check that the database server is running and reachable",
    );
  }

  async acquireConnection(): Promise<IConnection<PoolConnection>> {
    const raw = await this.getConnection();
    return new MysqlConnection(raw);
  }

  async runTestSql(): Promise<void> {
    if (!this.pool) {
      return;
    }

    await this.query(sql`SELECT 1 + 1`);
  }

  async query(sql: string, connection?: Connection): Promise<any>;
  async query({ sql, values }: Sql, connection?: Connection): Promise<any>;
  async query(rawSql: Sql | string, connection?: Connection): Promise<any> {
    try {
      return await this.run(rawSql, connection);
    } catch (error) {
      throw toConstraintViolation(error);
    }
  }

  private run(rawSql: Sql | string, connection?: Connection): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.pool) {
        // Settle the promise: a bare return left the caller waiting forever.
        return reject(new PoolNotFound());
      }

      const qb = connection ? connection : this.pool;

      if (typeof rawSql === "string") {
        qb.query(rawSql, (error, results, fields) => {
          if (error) {
            return reject(error);
          }

          if (this.isDebug) {
            this.logger.info(`Query: ${rawSql}`);
          }

          if (connection) {
            resolve({ results, fields, error });
          } else {
            resolve(results);
          }
        });
      } else {
        const { sql, values } = rawSql;

        qb.query(sql, values, (error, results, fields) => {
          if (error) {
            return reject(error);
          }

          if (this.isDebug) {
            this.logger.info(`Query: ${sql}, # ${stringifyForLog(values)}`);
            this.logger.info(`Results: ${results}`);
            this.logger.info(`Error: ${stringifyForLog(error)}`);
          }

          if (connection) {
            resolve({ results, fields, error });
          } else {
            resolve(results);
          }
        });
      }
    });
  }

  async close(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.pool) {
        // Nothing to end: closing before connect(), or a second time, is a
        // no-op. A bare return here left the promise pending.
        return resolve();
      }

      const pool = this.pool;
      pool.end((error) => {
        if (error) {
          return reject(error);
        }

        if (this.pool === pool) this.pool = undefined;
        resolve();
      });
    });
  }

  private static readonly ISOLATION_LEVEL_SQL: Record<string, string> = {
    "READ UNCOMMITTED": "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
    "READ COMMITTED": "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    "REPEATABLE READ": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
    "SERIALIZABLE": "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
  };

  async setTransactionIsolationLevel(
    connection: Connection,
    level: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    validateIsolationLevel(level);

    const safeSql = MySqlConnector.ISOLATION_LEVEL_SQL[level];
    if (!safeSql) {
      throw new OrmError(
        OrmErrorCode.INVALID_CONFIG,
        `Invalid isolation level: ${level}`,
      );
    }

    return new Promise((resolve, reject) => {
      if (!connection) {
        return reject(new ConnectionNotFound());
      }

      /**
       * The isolation level set on a connection applies only to transactions that run on that connection.
       */
      connection.query(safeSql, (error) => {
        if (error) {
          return reject(error);
        }

        resolve();
      });
    });
  }

  /**
   * The level a transaction runs at when none is requested. InnoDB's own
   * default is REPEATABLE READ, so it is always set explicitly.
   */
  private static readonly ORM_DEFAULT_ISOLATION: TRANSACTION_ISOLATION_LEVEL = "READ COMMITTED";

  async startTransaction(
    connection: Connection,
    level?: TRANSACTION_ISOLATION_LEVEL,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!connection) {
        return reject(new ConnectionNotFound());
      }

      const beginTx = () => {
        connection.beginTransaction((error) => {
          if (error) {
            return reject(error);
          }
          resolve();
        });
      };

      // Always set the level. Skipping it when it matched InnoDB's default
      // ran a requested REPEATABLE READ at whatever the server or a SET
      // SESSION had made the session's default.
      this.setTransactionIsolationLevel(
        connection,
        level ?? MySqlConnector.ORM_DEFAULT_ISOLATION,
      )
        .then(beginTx)
        .catch(reject);
    });
  }

  async rollback(connection: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!connection) {
        return reject(new ConnectionNotFound());
      }

      connection.rollback((rollbackErr) => {
        if (rollbackErr) {
          // Rollback failed — destroy connection instead of returning to pool
          connection.destroy();
          reject(rollbackErr);
          return;
        }
        connection.release();
        resolve();
      });
    });
  }

  async commit(connection: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!connection) {
        return reject(new ConnectionNotFound());
      }

      connection.commit((error) => {
        if (error) {
          // A lost connection leaves the outcome unknown unless COMMIT was
          // never sent.
          const failure = commitFailure(error);
          connection.rollback((rollbackErr) => {
            if (rollbackErr) {
              // Both commit and rollback failed — destroy connection
              connection.destroy();
              reject(failure);
              return;
            }
            connection.release();
            reject(failure);
          });
          return;
        }

        connection.release();
        resolve();
      });
    });
  }
}

/**
 * Server versions already warned about: every connection to the same server
 * (named connections, per-tenant databases, the migration CLI) would repeat
 * the same warning.
 */
const warnedMariaDbAsMySql = new Set<string>();

/**
 * The warning a connection with `type: "mysql"` logs, once per server
 * version, when the server turns out to be MariaDB. The driver then resolves its features from the MySQL
 * table, which leaves the MariaDB-only ones off. Switching the type is not
 * done for the user: on an existing schema, `synchronize` would then change
 * `uuid` columns.
 *
 * @internal Package-internal — not a public API.
 */
export function mariaDbDeclaredAsMySqlWarning(serverVersion: string): string {
  return (
    `The server is MariaDB (${serverVersion}) but the connection declares type: "mysql", ` +
    `so the ORM uses MySQL's feature set: uuid columns are CHAR(36) and insertManyAndReturn() is unsupported. ` +
    `Set type: "mariadb" to use MariaDB's features. ` +
    `On an existing schema, synchronize then changes uuid columns to MariaDB's UUID type.`
  );
}
