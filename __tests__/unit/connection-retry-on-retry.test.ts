/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `retry.onRetry` receives each failed connection attempt that another
 * attempt follows, before the wait, and replaces the per-attempt warning.
 * The last attempt's failure is thrown by connect(), not passed to it.
 */
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { validateDatabaseClientOptions } from "../../src/core/DatabaseClientOptions";

jest.mock("../../src/dialects/postgres/PostgresConnector", () => ({
  PostgresConnector: jest.fn().mockImplementation(() => ({ connect: jest.fn(), close: jest.fn() })),
}));

function freshClient() {
  const { DatabaseClient } = require("../../src/DatabaseClient");
  (DatabaseClient as any).instance = undefined;
  return DatabaseClient.getInstance();
}

function connectorThatFails(...outcomes: Array<Error | undefined>) {
  const { PostgresConnector } = require("../../src/dialects/postgres/PostgresConnector");
  const connect = jest.fn();
  for (const outcome of outcomes) {
    if (outcome) connect.mockRejectedValueOnce(outcome);
    else connect.mockResolvedValueOnce(undefined);
  }
  PostgresConnector.mockImplementation(() => ({ connect, close: jest.fn() }));
  return connect;
}

const connectionFailed = (message: string) =>
  new OrmError(OrmErrorCode.CONNECTION_FAILED, message, undefined, { cause: new Error(message) });

const baseOptions = {
  type: "postgres" as const,
  host: "localhost",
  port: 5432,
  username: "test",
  password: "test",
  database: "testdb",
  entities: [],
};

describe("retry.onRetry", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("receives each failed attempt that another attempt follows, before the wait", async () => {
    const first = connectionFailed("ECONNREFUSED");
    const second = connectionFailed("the database system is starting up");
    const connect = connectorThatFails(first, second, undefined);
    const onRetry = jest.fn();

    const done = freshClient().connect({ ...baseOptions, retry: { maxAttempts: 5, backoffMs: 100, onRetry } });

    await jest.advanceTimersByTimeAsync(0);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenLastCalledWith({ attempt: 1, maxAttempts: 5, delayMs: 100, error: first });
    expect(connect).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(100);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenLastCalledWith({ attempt: 2, maxAttempts: 5, delayMs: 200, error: second });

    await jest.advanceTimersByTimeAsync(200);
    await done;
    expect(connect).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("does not receive the last attempt's failure, which connect() throws", async () => {
    const last = connectionFailed("final");
    connectorThatFails(connectionFailed("first"), last);
    const onRetry = jest.fn();

    const done = freshClient()
      .connect({ ...baseOptions, retry: { maxAttempts: 2, backoffMs: 10, onRetry } })
      .catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(10);

    expect(await done).toBe(last);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0][0].attempt).toBe(1);
  });

  it("replaces the per-attempt warning, and the warning stays without it", async () => {
    connectorThatFails(connectionFailed("first"), undefined);
    const client = freshClient();
    const warn = jest.spyOn((client as any).logger, "warn").mockImplementation(() => undefined);

    const done = client.connect({ ...baseOptions, retry: { maxAttempts: 2, backoffMs: 10, onRetry: jest.fn() } });
    await jest.advanceTimersByTimeAsync(10);
    await done;
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Connection attempt"));

    connectorThatFails(connectionFailed("first"), undefined);
    const withoutCallback = freshClient();
    const warnWithout = jest.spyOn((withoutCallback as any).logger, "warn").mockImplementation(() => undefined);
    const doneWithout = withoutCallback.connect({ ...baseOptions, retry: { maxAttempts: 2, backoffMs: 10 } });
    await jest.advanceTimersByTimeAsync(10);
    await doneWithout;
    expect(warnWithout).toHaveBeenCalledWith("Connection attempt 1/2 failed. Retrying in 10ms...");
  });

  it("logs an error the callback throws and keeps retrying", async () => {
    const connect = connectorThatFails(connectionFailed("first"), undefined);
    const client = freshClient();
    const error = jest.spyOn((client as any).logger, "error").mockImplementation(() => undefined);

    const done = client.connect({
      ...baseOptions,
      retry: {
        maxAttempts: 2,
        backoffMs: 10,
        onRetry: () => {
          throw new Error("metrics are down");
        },
      },
    });
    await jest.advanceTimersByTimeAsync(10);
    await done;

    expect(connect).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("retry.onRetry threw while handling attempt 1/2: metrics are down"));
  });

  it("passes an error that is not an OrmError as ORM_CONNECTION_FAILED with it as cause", async () => {
    const raw = new Error("socket hang up");
    connectorThatFails(raw, undefined);
    const onRetry = jest.fn();

    const done = freshClient().connect({ ...baseOptions, retry: { maxAttempts: 2, backoffMs: 10, onRetry } });
    await jest.advanceTimersByTimeAsync(10);
    await done;

    const received = onRetry.mock.calls[0][0].error;
    expect(received).toBeInstanceOf(OrmError);
    expect(received.code).toBe(OrmErrorCode.CONNECTION_FAILED);
    expect(received.cause).toBe(raw);
  });

  it("rejects an onRetry that is not a function at register()", () => {
    expect(() =>
      validateDatabaseClientOptions({ ...baseOptions, retry: { onRetry: "log" } } as any),
    ).toThrow(/retry\.onRetry/);
  });
});
