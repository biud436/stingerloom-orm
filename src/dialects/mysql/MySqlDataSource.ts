/* eslint-disable @typescript-eslint/no-explicit-any */
import { Connection } from "./Connection";
import { IConnector } from "../../core/IConnector";
import { IDataSource } from "../IDataSource";
import { TRANSACTION_ISOLATION_LEVEL } from "../IsolationLevel";
import { MySqlConnectionError } from "./MySqlConnectionError";
import { validateSavepointName } from "../../utils/validateSavepointName";
import type { Sql } from "../../utils/sqlTag";
import type { DriverQueryOptions } from "../../types/DriverQueryOptions";
import { mysqlQueryWithOptions } from "./mysqlQueryWithOptions";
import { transactionRolledBack } from "../rollbackFailure";

/**
 * The server errors that roll back the whole transaction, not the statement
 * alone: a deadlock (1213), a full lock table (1206), and on MariaDB with
 * `innodb_snapshot_isolation` a write to a row that another transaction
 * changed (1020).
 */
const TRANSACTION_ENDING_ERRNOS = new Set([1213, 1206, 1020]);

/** The bit of an OK packet's `serverStatus` that says a transaction is open. */
const SERVER_STATUS_IN_TRANS = 1;

/** Statements that commit the open transaction before they run. */
const COMMITS_FIRST = /^\s*(?:ALTER|CREATE|DROP|RENAME|TRUNCATE)\b/i;

/** A session setting: it writes no row, and the ORM puts the ones it changed back with it. */
const SETS_SESSION = /^\s*SET\b/i;

export class MySqlDataSource implements IDataSource {
  private connection?: Connection;
  /**
   * Whether COMMIT ran on this session's connection. A failed COMMIT ends
   * the transaction too: the connector rolls it back and releases the
   * connection, so a ROLLBACK after it has nothing left to do.
   */
  private commitAttempted = false;
  /** Whether {@link startTransaction} opened a transaction that COMMIT, ROLLBACK or a DDL statement has not ended. */
  private inTransaction = false;
  /**
   * The error with which the server rolled the open transaction back. It
   * would commit each later statement on its own, so none is sent but `SET`.
   */
  private rolledBackBy?: { error: unknown };
  /** Settles once the statements issued so far have run. */
  private pending?: Promise<void>;

  constructor(private readonly connector: IConnector) {}

  async createConnection() {
    this.connection = await this.connector.getConnection();
    this.commitAttempted = false;
    this.endTransaction();

    if (!this.connection) {
      throw new MySqlConnectionError();
    }
  }

  async close() {
    if (!this.connection) {
      return;
    }

    const conn = this.connection;
    this.connection = undefined;
    this.endTransaction();
    try {
      conn.release();
    } catch {
      // Ignore if the connection was already released
    }
  }

  async startTransaction(level?: TRANSACTION_ISOLATION_LEVEL) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    await this.connector.startTransaction(this.connection, level);
    this.rolledBackBy = undefined;
    this.inTransaction = true;
  }

  async rollback() {
    if (!this.connection) {
      if (this.commitAttempted) return;
      throw new MySqlConnectionError();
    }

    // Our ref is dropped first: the connector may already have
    // released/destroyed the connection while handling a rollback error, so a
    // later close() must not release it a second time (double-release can hand
    // the same physical connection to two callers).
    if (this.pending) await this.pending;
    try {
      await this.connector.rollback(this.takeConnection());
    } finally {
      this.endTransaction();
    }
  }

  async commit() {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    if (this.pending) await this.pending;
    if (this.rolledBackBy) {
      const { error } = this.rolledBackBy;
      this.commitAttempted = true;
      try {
        await this.rollback();
      } catch {
        // The connector dropped the connection. Nothing was stored either way.
      }
      throw transactionRolledBack(error);
    }

    // See rollback(): the connector may release the connection while recovering
    // from a commit error, so always drop our ref to avoid a double-release.
    this.commitAttempted = true;
    try {
      await this.connector.commit(this.takeConnection());
    } finally {
      this.endTransaction();
    }
  }

  /**
   * The connection, which the session no longer has: a statement issued
   * while COMMIT or ROLLBACK is on its way would run after it, outside the
   * transaction.
   */
  private takeConnection(): Connection {
    const connection = this.connection;
    if (!connection) throw new MySqlConnectionError();
    this.connection = undefined;
    return connection;
  }

  async query(sql: string) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    return await this.inTurn(sql, (connection) => this.connector.query(sql, connection));
  }

  async queryWithOptions(sql: Sql, options: DriverQueryOptions) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    return this.inTurn(sql, (connection) => mysqlQueryWithOptions(connection as any, sql, options));
  }

  /**
   * Runs `statement` after the ones already issued. The driver would queue it
   * on the connection and send it as soon as they are answered. One that
   * comes after a deadlock would then commit on its own, before the caller
   * has seen the error.
   */
  private inTurn<T>(sql: string | Sql, run: (connection: Connection) => Promise<T>): Promise<T> {
    if (!this.inTransaction) return run(this.connection!);
    const turn = this.pending ? this.pending.then(() => this.send(sql, run)) : this.send(sql, run);
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    this.pending = settled;
    void settled.then(() => {
      if (this.pending === settled) this.pending = undefined;
    });
    return turn;
  }

  private async send<T>(sql: string | Sql, run: (connection: Connection) => Promise<T>): Promise<T> {
    const is = (kind: RegExp) => kind.test(typeof sql === "string" ? sql : sql.sql);
    if (this.rolledBackBy && !is(SETS_SESSION)) throw transactionRolledBack(this.rolledBackBy.error);
    if (!this.connection) throw new MySqlConnectionError();
    try {
      const result = await run(this.connection);
      const status = (result as { results?: { serverStatus?: number } } | undefined)?.results?.serverStatus;
      // DDL has committed what came before it, and ended the transaction.
      if (status !== undefined && !this.rolledBackBy && !(status & SERVER_STATUS_IN_TRANS)) {
        this.inTransaction = false;
      }
      return result;
    } catch (error) {
      const errno = (error as { errno?: number } | null)?.errno;
      if (errno !== undefined && TRANSACTION_ENDING_ERRNOS.has(errno)) {
        if (is(COMMITS_FIRST)) this.inTransaction = false;
        else this.rolledBackBy = { error };
      }
      throw error;
    }
  }

  private endTransaction(): void {
    this.inTransaction = false;
    this.rolledBackBy = undefined;
    this.pending = undefined;
  }

  async savepoint(name: string) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    validateSavepointName(name);
    const escaped = `\`${name.replace(/`/g, "``")}\``;
    await this.query(`SAVEPOINT ${escaped}`);
  }

  async rollbackTo(name: string) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    validateSavepointName(name);
    const escaped = `\`${name.replace(/`/g, "``")}\``;
    await this.query(`ROLLBACK TO ${escaped}`);
  }
}
