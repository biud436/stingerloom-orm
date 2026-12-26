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
 * alone: a deadlock (1213), and on MariaDB with `innodb_snapshot_isolation` a
 * write to a row that another transaction changed (1020).
 */
const TRANSACTION_ENDING_ERRNOS = new Set([1213, 1020]);

export class MySqlDataSource implements IDataSource {
  private connection?: Connection;
  /**
   * Whether COMMIT ran on this session's connection. A failed COMMIT ends
   * the transaction too: the connector rolls it back and releases the
   * connection, so a ROLLBACK after it has nothing left to do.
   */
  private commitAttempted = false;
  /** Whether {@link startTransaction} opened a transaction that COMMIT or ROLLBACK has not ended. */
  private inTransaction = false;
  /**
   * The error with which the server rolled the open transaction back. It
   * would commit each later statement on its own, so none is sent.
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

    // Clear the ref in `finally`: the connector may already have
    // released/destroyed the connection while handling a rollback error, so a
    // later close() must not release it a second time (double-release can hand
    // the same physical connection to two callers).
    if (this.pending) await this.pending;
    try {
      await this.connector.rollback(this.connection);
    } finally {
      this.connection = undefined;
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
      await this.connector.commit(this.connection);
    } finally {
      this.connection = undefined;
      this.endTransaction();
    }
  }

  async query(sql: string) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    return await this.inTurn((connection) => this.connector.query(sql, connection));
  }

  async queryWithOptions(sql: Sql, options: DriverQueryOptions) {
    if (!this.connection) {
      throw new MySqlConnectionError();
    }

    return this.inTurn((connection) => mysqlQueryWithOptions(connection as any, sql, options));
  }

  /**
   * Runs `statement` after the ones already issued. The driver would queue it
   * on the connection and send it as soon as they are answered. One that
   * comes after a deadlock would then commit on its own, before the caller
   * has seen the error.
   */
  private inTurn<T>(statement: (connection: Connection) => Promise<T>): Promise<T> {
    if (!this.inTransaction) return statement(this.connection!);
    const turn = this.pending ? this.pending.then(() => this.send(statement)) : this.send(statement);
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

  private async send<T>(statement: (connection: Connection) => Promise<T>): Promise<T> {
    if (this.rolledBackBy) throw transactionRolledBack(this.rolledBackBy.error);
    if (!this.connection) throw new MySqlConnectionError();
    try {
      return await statement(this.connection);
    } catch (error) {
      const errno = (error as { errno?: number } | null)?.errno;
      if (errno !== undefined && TRANSACTION_ENDING_ERRNOS.has(errno)) this.rolledBackBy = { error };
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
