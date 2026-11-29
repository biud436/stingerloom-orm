/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A ROLLBACK that fails because the connection is gone reports
 * `ORM_CONNECTION_LOST`; any other ROLLBACK failure reports
 * `ORM_TRANSACTION_ROLLBACK_FAILED`. Both keep the error that failed the
 * transaction as the cause and the ROLLBACK's error as `rollbackError`.
 * The real driver errors are pinned by
 * `__tests__/integration/transaction-connection-lost.test.ts`.
 */
import "reflect-metadata";
import { isConnectionLostError, rollbackFailure } from "../../src/dialects/rollbackFailure";
import { Transactional } from "../../src/decorators/Transactional";
import { TransactionSessionManager } from "../../src/dialects/TransactionSessionManager";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

jest.mock("../../src/dialects/TransactionSessionManager");

const withFields = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields);

describe("isConnectionLostError", () => {
  it.each([
    ["mysql2: a fatal error", withFields("Connection lost: The server closed the connection.", { code: "PROTOCOL_CONNECTION_LOST", fatal: true })],
    ["mysql2: a closed connection", withFields("Can't add new command when connection is in closed state", { fatal: true })],
    ["MariaDB: the connection was killed", withFields("Connection was killed", { errno: 1927, sqlState: "70100" })],
    ["MySQL 8: the server closed an idle connection", withFields("The client was disconnected by the server because of inactivity.", { errno: 4031 })],
    ["PostgreSQL: the backend was terminated", withFields("terminating connection due to administrator command", { code: "57P01" })],
    ["PostgreSQL: a connection exception", withFields("connection failure", { code: "08006" })],
    ["pg: the socket closed", new Error("Connection terminated unexpectedly")],
    ["pg: a client after a connection error", new Error("Client has encountered a connection error and is not queryable")],
    ["a reset socket", withFields("read ECONNRESET", { code: "ECONNRESET" })],
  ])("recognizes %s", (_label, error) => {
    expect(isConnectionLostError(error)).toBe(true);
  });

  it.each([
    ["a unique violation", withFields("duplicate key", { code: "23505" })],
    ["a MySQL duplicate entry", withFields("Duplicate entry", { code: "ER_DUP_ENTRY", errno: 1062, fatal: false })],
    ["a plain error", new Error("rollback failed")],
    ["a message that only mentions a connection", new Error("connection lost mid-rollback")],
    ["a string", "Connection terminated unexpectedly"],
    ["undefined", undefined],
  ])("does not take %s for a lost connection", (_label, error) => {
    expect(isConnectionLostError(error)).toBe(false);
  });
});

describe("rollbackFailure", () => {
  it("reports a ROLLBACK on a lost connection as ORM_CONNECTION_LOST", () => {
    const failure = new Error("the work failed");
    const rollbackError = new Error("Connection terminated unexpectedly");

    const error: any = rollbackFailure(failure, rollbackError);

    expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
    expect(error.message).toContain("the work failed");
    expect(error.cause).toBe(failure);
    expect(error.rollbackError).toBe(rollbackError);
  });

  it("reports it when only the error that failed the transaction says so", () => {
    const failure = withFields("terminating connection due to administrator command", { code: "57P01" });

    const error: any = rollbackFailure(failure, new Error("rollback failed"));

    expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
    expect(error.cause).toBe(failure);
  });

  it("reports any other ROLLBACK failure as ORM_TRANSACTION_ROLLBACK_FAILED", () => {
    const failure = new Error("the work failed");
    const rollbackError = new Error("rollback failed");

    const error: any = rollbackFailure(failure, rollbackError);

    expect(error.code).toBe(OrmErrorCode.TRANSACTION_ROLLBACK_FAILED);
    expect(error.message).toBe("Transaction failed and rollback also failed: the work failed");
    expect(error.cause).toBe(failure);
    expect(error.rollbackError).toBe(rollbackError);
  });
});

describe("@Transactional when its ROLLBACK fails", () => {
  const MockedTSM = TransactionSessionManager as jest.MockedClass<typeof TransactionSessionManager>;

  function sessionWhoseRollbackFails(rollbackError: Error) {
    const close = jest.fn().mockResolvedValue(undefined);
    MockedTSM.mockImplementation(
      () =>
        ({
          connect: jest.fn().mockResolvedValue(undefined),
          startTransaction: jest.fn().mockResolvedValue(undefined),
          commit: jest.fn().mockResolvedValue(undefined),
          rollback: jest.fn().mockRejectedValue(rollbackError),
          close,
        }) as any,
    );
    return { close };
  }

  class Work {
    constructor(private readonly failure: Error) {}

    @Transactional()
    async run(): Promise<void> {
      throw this.failure;
    }
  }

  it("keeps the method's error as the cause instead of throwing the ROLLBACK's", async () => {
    const rollbackError = new Error("rollback failed");
    const { close } = sessionWhoseRollbackFails(rollbackError);
    const failure = new Error("the work failed");

    const error: any = await new Work(failure).run().catch((e) => e);

    expect(error.code).toBe(OrmErrorCode.TRANSACTION_ROLLBACK_FAILED);
    expect(error.cause).toBe(failure);
    expect(error.rollbackError).toBe(rollbackError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reports a ROLLBACK on a lost connection as ORM_CONNECTION_LOST", async () => {
    sessionWhoseRollbackFails(new Error("Connection terminated unexpectedly"));

    const error: any = await new Work(new Error("the work failed")).run().catch((e) => e);

    expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
  });
});
