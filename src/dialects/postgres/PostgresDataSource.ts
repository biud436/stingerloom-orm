/* eslint-disable @typescript-eslint/no-explicit-any */
import { Sql } from "../../utils/sqlTag";
import { IConnector } from "../../core/IConnector";
import { IDataSource } from "../IDataSource";
import { TRANSACTION_ISOLATION_LEVEL } from "../IsolationLevel";
import { PostgresConnectionError } from "./PostgresConnectionError";
import { PostgresConnector } from "./PostgresConnector";
import { MetadataContext } from "../../metadata/MetadataContext";
import { validateSavepointName } from "../../utils/validateSavepointName";
import type { DriverQueryOptions } from "../../types/DriverQueryOptions";
import { pgQueryWithOptions } from "./pgQueryWithOptions";
import { isTransactionRolledBack, transactionRolledBack } from "../rollbackFailure";
import { isFailedTransactionError } from "../../core/entity-manager/internal-utils";

/** Whether the server refused a statement with `error`, or the ORM error made from it: it has a SQLSTATE. */
function isServerError(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return true;
  return cause !== undefined && isServerError(cause);
}

export class PostgresDataSource implements IDataSource {
  private connection?: any;
  /**
   * The schema the open transaction's search_path names — `null` while that
   * is unknown — or `undefined` when this session does not follow it: no
   * transaction, or a tenant strategy that leaves search_path alone.
   */
  private searchPath?: string | null;
  /** The search_path at each open savepoint, which ROLLBACK TO brings back. */
  private savepointPaths: Array<{ name: string; searchPath: string | null }> = [];
  /** Settles once the statements queued behind a search_path switch have run. */
  private queue?: Promise<void>;
  /**
   * Whether COMMIT ran on this session's connection. A failed COMMIT ends
   * the transaction too: the connector rolls it back and releases the
   * client, so a ROLLBACK after it has nothing left to do.
   */
  private commitAttempted = false;
  /**
   * The error that failed the open transaction, until a ROLLBACK TO brings
   * it back: PostgreSQL then accepts no other statement.
   */
  private failure?: unknown;

  constructor(private readonly connector: IConnector) {}

  async createConnection() {
    this.connection = await this.connector.getConnection();
    this.commitAttempted = false;

    if (!this.connection) {
      throw new PostgresConnectionError();
    }
  }

  async close() {
    if (!this.connection) {
      return;
    }

    try {
      this.connection.release();
    } catch {
      // Ignore if the connection was already released
    }
    this.connection = undefined;
    this.endTransaction();
  }

  async startTransaction(level?: TRANSACTION_ISOLATION_LEVEL) {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    await this.connector.startTransaction(this.connection, level);
    this.failure = undefined;
    // The connector pointed search_path at the tenant active at BEGIN.
    this.searchPath =
      this.connector instanceof PostgresConnector
        ? this.connector.searchPathFor(MetadataContext.getCurrentTenant())
        : undefined;
    this.savepointPaths = [];
  }

  async rollback() {
    if (!this.connection) {
      if (this.commitAttempted) return;
      throw new PostgresConnectionError();
    }

    if (this.queue) await this.queue;
    try {
      // PostgresConnector.rollback() always releases the client (destructively
      // on failure), so the reference is gone even when the connector throws —
      // otherwise a later close() would attempt a double release.
      await this.connector.rollback(this.takeConnection());
    } finally {
      this.endTransaction();
    }
  }

  async commit() {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    if (this.queue) await this.queue;
    this.commitAttempted = true;
    try {
      // PostgresConnector.commit() always releases the client (destructively
      // on failure), as rollback() does.
      await this.connector.commit(this.takeConnection());
    } catch (error) {
      throw isTransactionRolledBack(error) ? transactionRolledBack(this.failure) : error;
    } finally {
      // PostgresConnector.commit() always releases the client (destructively
      // on failure), so clear the reference even when the connector throws.
      this.connection = undefined;
      this.endTransaction();
    }
  }

  async query(sql: string | Sql) {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    return await this.watched(
      this.inTenantSchema((client) => this.connector.query(sql as any, client)),
    );
  }

  async queryWithOptions(sql: Sql, options: DriverQueryOptions) {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    return this.watched(
      this.inTenantSchema((client) => pgQueryWithOptions(client, sql, options)),
    );
  }

  async savepoint(name: string) {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    validateSavepointName(name);
    const escaped = `"${name.replace(/"/g, '""')}"`;
    await this.watched(
      this.inOrder((client) => {
        if (this.searchPath !== undefined) {
          this.savepointPaths.push({ name, searchPath: this.searchPath });
        }
        return this.connector.query(`SAVEPOINT ${escaped}`, client);
      }),
    );
  }

  async rollbackTo(name: string) {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }

    validateSavepointName(name);
    const escaped = `"${name.replace(/"/g, '""')}"`;
    await this.watched(
      this.inOrder(async (client) => {
        const done = this.connector.query(`ROLLBACK TO SAVEPOINT ${escaped}`, client);
        if (this.searchPath !== undefined) {
          // ROLLBACK TO also undoes the SET LOCALs issued since the savepoint.
          let index = this.savepointPaths.length - 1;
          while (index >= 0 && this.savepointPaths[index].name !== name) index--;
          if (index >= 0) {
            this.searchPath = this.savepointPaths[index].searchPath;
            this.savepointPaths.length = index + 1;
          } else {
            this.searchPath = null;
          }
        }
        try {
          return await done;
        } catch (e) {
          if (this.searchPath !== undefined) this.searchPath = null;
          throw e;
        }
      }),
    );
  }

  /**
   * Runs `statement` under the search_path of the tenant active when it is
   * issued. The transaction's `SET LOCAL search_path` names the tenant that
   * began it, so work for another one inside it — a nested
   * `MetadataContext.run()`, or a transaction begun before any tenant was
   * set — first points search_path at that tenant's schema. Statements issued
   * while such a switch is under way queue behind it: each still runs under
   * its own tenant's schema when several are in flight.
   */
  private inTenantSchema<T>(statement: (client: any) => Promise<T>): Promise<T> {
    if (this.searchPath === undefined) return statement(this.connection);
    const connector = this.connector as PostgresConnector;
    const schema = connector.searchPathFor(MetadataContext.getCurrentTenant());
    if (!this.queue && schema === this.searchPath) {
      return statement(this.connection);
    }
    return this.enqueue(async () => {
      const client = this.openConnection();
      if (schema !== undefined && schema !== this.searchPath) {
        this.searchPath = null;
        await connector.setLocalSearchPath(client, schema);
        this.searchPath = schema;
      }
      return statement(client);
    });
  }

  /**
   * Keeps the error of a statement the server refused in {@link failure}.
   * The statements after it fail with `25P02` until one succeeds, which only
   * a ROLLBACK TO can do.
   */
  private async watched<T>(statement: Promise<T>): Promise<T> {
    try {
      const result = await statement;
      this.failure = undefined;
      return result;
    } catch (error) {
      if (isServerError(error) && !isFailedTransactionError(error)) this.failure ??= error;
      throw error;
    }
  }

  /** Runs `work` after the statements already queued, if any. */
  private inOrder<T>(work: (client: any) => Promise<T>): Promise<T> {
    if (!this.queue) return work(this.connection);
    return this.enqueue(() => work(this.openConnection()));
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const turn = (this.queue ?? Promise.resolve()).then(work);
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    this.queue = settled;
    void settled.then(() => {
      if (this.queue === settled) this.queue = undefined;
    });
    return turn;
  }

  /**
   * The client, which the session no longer has: a statement issued while
   * COMMIT or ROLLBACK is on its way would run after it, outside the
   * transaction.
   */
  private takeConnection(): any {
    const client = this.openConnection();
    this.connection = undefined;
    return client;
  }

  private openConnection(): any {
    if (!this.connection) {
      throw new PostgresConnectionError();
    }
    return this.connection;
  }

  private endTransaction(): void {
    this.searchPath = undefined;
    this.savepointPaths = [];
    this.queue = undefined;
  }
}
