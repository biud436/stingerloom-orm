/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A connector or data source used before it connected throws an `OrmError`
 * with `ORM_NOT_CONNECTED`.
 *
 * `PoolNotFound`, `ConnectionNotFound` and the per-driver `*ConnectionError`
 * classes extended a bare `Error`, so `e instanceof OrmError` was false and
 * they had no `code`. Each is an `OrmError` now; the class, its export from the
 * driver subpath and its message stay as they were.
 */
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import * as mysql from "../../src/dialects/mysql";
import * as postgres from "../../src/dialects/postgres";
import * as sqlite from "../../src/dialects/sqlite";
import { TransactionSessionManager } from "../../src/dialects/TransactionSessionManager";

async function rejectionOf(fn: () => Promise<unknown>): Promise<any> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected the call to reject");
}

function expectNotConnected(error: any, cls: Function, message: string) {
  expect(error).toBeInstanceOf(cls);
  expect(error).toBeInstanceOf(OrmError);
  expect(error.code).toBe(OrmErrorCode.NOT_CONNECTED);
  expect(error.name).toBe(cls.name);
  expect(error.message).toBe(message);
}

describe("driver errors before connecting", () => {
  describe("MySQL", () => {
    it("rejects a query without a pool with PoolNotFound", async () => {
      const error = await rejectionOf(() => new mysql.MySqlConnector().query("SELECT 1"));
      expectNotConnected(error, mysql.PoolNotFound, "Pool does not exist.");
    });

    it("rejects getConnection() without a pool with PoolNotFound", async () => {
      const error = await rejectionOf(() => new mysql.MySqlConnector().getConnection());
      expectNotConnected(error, mysql.PoolNotFound, "Pool does not exist.");
    });

    it("rejects a transaction call without a connection with ConnectionNotFound", async () => {
      const error = await rejectionOf(() =>
        new mysql.MySqlConnector().startTransaction(undefined as any),
      );
      expectNotConnected(error, mysql.ConnectionNotFound, "Connection does not exist.");
    });

    it("rejects a data source transaction before createConnection() with MySqlConnectionError", async () => {
      const source = new mysql.MySqlDataSource(new mysql.MySqlConnector());
      const error = await rejectionOf(() => source.startTransaction());
      expectNotConnected(error, mysql.MySqlConnectionError, "Database connection is not established.");
    });
  });

  describe("PostgreSQL", () => {
    it("rejects getConnection() without a pool with PoolNotFound", async () => {
      const error = await rejectionOf(() => new postgres.PostgresConnector().getConnection());
      expectNotConnected(error, postgres.PoolNotFound, "PostgreSQL pool does not exist.");
    });

    it("rejects getConnection() after close() with PoolNotFound, and closes once", async () => {
      // pg's ended pool threw its own "Cannot use a pool after calling end on
      // the pool", and a second close() "Called end on pool more than once".
      const connector = new postgres.PostgresConnector();
      const end = jest.fn().mockResolvedValue(undefined);
      (connector as any).pool = { end };

      await connector.close();
      await connector.close();

      expect(end).toHaveBeenCalledTimes(1);
      const error = await rejectionOf(() => connector.getConnection());
      expectNotConnected(error, postgres.PoolNotFound, "PostgreSQL pool does not exist.");
    });

    it("rejects a transaction call without a connection with ConnectionNotFound", async () => {
      const error = await rejectionOf(() =>
        new postgres.PostgresConnector().startTransaction(undefined),
      );
      expectNotConnected(error, postgres.ConnectionNotFound, "PostgreSQL connection does not exist.");
    });

    it("rejects a data source transaction before createConnection() with PostgresConnectionError", async () => {
      const source = new postgres.PostgresDataSource(new postgres.PostgresConnector());
      const error = await rejectionOf(() => source.startTransaction());
      expectNotConnected(
        error,
        postgres.PostgresConnectionError,
        "PostgreSQL database connection is not established.",
      );
    });
  });

  describe("SQLite", () => {
    it("rejects getConnection() before connect() with ConnectionNotFound", async () => {
      const error = await rejectionOf(() => new sqlite.SqliteConnector().getConnection());
      expectNotConnected(error, sqlite.ConnectionNotFound, "SQLite connection does not exist.");
    });

    it("rejects a data source transaction before createConnection() with SqliteConnectionError", async () => {
      const source = new sqlite.SqliteDataSource(new sqlite.SqliteConnector());
      const error = await rejectionOf(() => source.startTransaction());
      expectNotConnected(
        error,
        sqlite.SqliteConnectionError,
        "SQLite database connection is not established.",
      );
    });
  });

  it("reaches a transaction session as ORM_NOT_CONNECTED, not as a wrapped connection failure", async () => {
    // The session wraps a connect failure that is not an OrmError in
    // DatabaseConnectionFailedError (ORM_CONNECTION_FAILED). A connector
    // without a database is not a failed connect, and now keeps its code.
    const error = await rejectionOf(() =>
      new TransactionSessionManager().connectWith(new sqlite.SqliteConnector(), "sqlite"),
    );
    expectNotConnected(error, sqlite.ConnectionNotFound, "SQLite connection does not exist.");
  });
});
