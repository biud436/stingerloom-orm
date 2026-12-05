/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A COMMIT whose connection is lost after it was sent may or may not have
 * committed, so it fails with `ORM_TRANSACTION_OUTCOME_UNKNOWN` instead of
 * the driver's error. A COMMIT the driver never sent, because the
 * connection was already gone, did not commit: `ORM_CONNECTION_LOST`, as
 * for a lost connection before COMMIT. Any other COMMIT error is unchanged.
 * The real driver errors are pinned by
 * `__tests__/integration/transaction-commit-connection-lost.test.ts`.
 */
import "reflect-metadata";
import { commitFailure } from "../../src/dialects/rollbackFailure";
import { PostgresConnector } from "../../src/dialects/postgres/PostgresConnector";
import { MySqlConnector } from "../../src/dialects/mysql/MySqlConnector";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { UniqueConstraintViolationError } from "../../src/errors/UniqueConstraintViolationError";

const withFields = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields);

describe("commitFailure", () => {
  it.each([
    ["pg: the socket closed while COMMIT ran", new Error("Connection terminated unexpectedly")],
    ["PostgreSQL: the backend was terminated during COMMIT", withFields("terminating connection due to administrator command", { code: "57P01" })],
    ["mysql2: the server closed the connection", withFields("Connection lost: The server closed the connection.", { code: "PROTOCOL_CONNECTION_LOST", fatal: true })],
    ["MariaDB: the connection was killed", withFields("Connection was killed", { errno: 1927 })],
    ["a reset socket", withFields("read ECONNRESET", { code: "ECONNRESET" })],
  ])("reports %s as ORM_TRANSACTION_OUTCOME_UNKNOWN", (_label, commitError) => {
    const error = commitFailure(commitError) as OrmError;

    expect(error).toBeInstanceOf(OrmError);
    expect(error.code).toBe(OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN);
    expect(error.message).toContain(commitError.message);
    expect(error.cause).toBe(commitError);
  });

  it.each([
    ["pg: a client after a connection error", new Error("Client has encountered a connection error and is not queryable")],
    ["pg: a closed client", new Error("Client was closed and is not queryable")],
    ["mysql2: a closed connection", withFields("Can't add new command when connection is in closed state", { fatal: true })],
  ])("reports %s, a COMMIT never sent, as ORM_CONNECTION_LOST", (_label, commitError) => {
    const error = commitFailure(commitError) as OrmError;

    expect(error).toBeInstanceOf(OrmError);
    expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
    expect(error.message).toContain("before COMMIT");
    expect(error.cause).toBe(commitError);
  });

  it.each([
    ["a deferred unique violation", withFields("duplicate key", { code: "23505" })],
    ["a serialization failure", withFields("could not serialize access", { code: "40001" })],
    ["a plain error", new Error("commit failed")],
  ])("returns %s as it is", (_label, commitError) => {
    expect(commitFailure(commitError)).toBe(commitError);
  });
});

describe("PostgresConnector.commit()", () => {
  function client(commitError: Error) {
    return {
      query: jest.fn((text: string) =>
        text === "COMMIT"
          ? Promise.reject(commitError)
          : Promise.reject(new Error("Client has encountered a connection error and is not queryable")),
      ),
      release: jest.fn(),
    };
  }

  it("fails a COMMIT whose connection is lost with ORM_TRANSACTION_OUTCOME_UNKNOWN", async () => {
    const commitError = new Error("Connection terminated unexpectedly");
    const c = client(commitError);

    const error: any = await new PostgresConnector().commit(c).catch((e) => e);

    expect(error.code).toBe(OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN);
    expect(error.cause).toBe(commitError);
    // The failed recovery ROLLBACK destroys the client, once.
    expect(c.release).toHaveBeenCalledTimes(1);
    expect(c.release).toHaveBeenCalledWith(true);
  });

  it("still maps a deferred constraint that fails at COMMIT", async () => {
    const c = {
      query: jest.fn((text: string) =>
        text === "COMMIT"
          ? Promise.reject(withFields("duplicate key value violates unique constraint", { code: "23505" }))
          : Promise.resolve({ rows: [] }),
      ),
      release: jest.fn(),
    };

    const error = await new PostgresConnector().commit(c).catch((e) => e);

    expect(error).toBeInstanceOf(UniqueConstraintViolationError);
    expect(c.release).toHaveBeenCalledWith();
  });
});

describe("MySqlConnector.commit()", () => {
  function connection(commitError: Error) {
    return {
      commit: jest.fn((cb: (error: Error | null) => void) => cb(commitError)),
      rollback: jest.fn((cb: (error: Error | null) => void) => cb(commitError)),
      destroy: jest.fn(),
      release: jest.fn(),
    };
  }

  it("fails a COMMIT whose connection is lost with ORM_TRANSACTION_OUTCOME_UNKNOWN", async () => {
    const commitError = withFields("Connection lost: The server closed the connection.", {
      code: "PROTOCOL_CONNECTION_LOST",
      fatal: true,
    });
    const c = connection(commitError);

    const error: any = await new MySqlConnector().commit(c as any).catch((e) => e);

    expect(error.code).toBe(OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN);
    expect(error.cause).toBe(commitError);
    expect(c.destroy).toHaveBeenCalledTimes(1);
    expect(c.release).not.toHaveBeenCalled();
  });

  it("fails a COMMIT on a closed connection with ORM_CONNECTION_LOST", async () => {
    const commitError = withFields("Can't add new command when connection is in closed state", { fatal: true });

    const error: any = await new MySqlConnector().commit(connection(commitError) as any).catch((e) => e);

    expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
    expect(error.cause).toBe(commitError);
  });

  it("rejects with any other COMMIT error as it is", async () => {
    const commitError = withFields("Deadlock found when trying to get lock", { errno: 1213, fatal: false });
    const c = {
      commit: jest.fn((cb: (error: Error | null) => void) => cb(commitError)),
      rollback: jest.fn((cb: (error: Error | null) => void) => cb(null)),
      destroy: jest.fn(),
      release: jest.fn(),
    };

    await expect(new MySqlConnector().commit(c as any)).rejects.toBe(commitError);
    expect(c.release).toHaveBeenCalledTimes(1);
  });
});
