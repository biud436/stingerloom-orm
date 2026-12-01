/* eslint-disable @typescript-eslint/no-explicit-any */
import { MigrationCli } from "../../src/migration/MigrationCli";
import { Migration, MigrationContext } from "../../src/migration/Migration";
import { MigrationErrorEvent } from "../../src/migration/MigrationRunner";
import { AdvisoryLockError } from "../../src/errors/AdvisoryLockError";

// The CLI creates a real PostgresMigrationRunner on a driver without
// runInTransaction, so each migration runs statement by statement.
const mockDriver = {
  acquireAdvisoryLock: jest.fn(),
  releaseAdvisoryLock: jest.fn(),
};
const mockQuery = jest.fn();

jest.mock("../../src/DatabaseClient", () => ({
  DatabaseClient: {
    getInstance: () => ({
      connect: jest.fn().mockResolvedValue({ query: (sql: string) => mockQuery(sql) }),
      close: jest.fn(),
      type: "postgres",
    }),
  },
}));

jest.mock("../../src/dialects/postgres/PostgresDriver", () => ({
  PostgresDriver: jest.fn().mockImplementation(() => mockDriver),
}));

const options: any = { type: "postgres", database: "testdb", entities: [] };

class CreateUsers extends Migration {
  async up(ctx: MigrationContext): Promise<void> {
    await ctx.query('CREATE TABLE "users" ("id" SERIAL PRIMARY KEY)');
  }
  async down(ctx: MigrationContext): Promise<void> {
    await ctx.query('DROP TABLE "users"');
  }
}

class Broken extends Migration {
  constructor(private readonly error: Error) {
    super();
  }
  async up(): Promise<void> {
    throw this.error;
  }
  async down(): Promise<void> {
    throw this.error;
  }
}

/** Makes the tracking table record `executed` as already run. */
function recordExecuted(executed: string[]): void {
  mockQuery.mockImplementation(async (sql: string) =>
    sql.startsWith("SELECT") ? executed.map((name) => ({ name })) : {},
  );
}

function collect(cli: MigrationCli): MigrationErrorEvent[] {
  const events: MigrationErrorEvent[] = [];
  cli.on("error", (event) => {
    events.push(event);
  });
  return events;
}

describe("MigrationCli error events", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDriver.acquireAdvisoryLock.mockResolvedValue(true);
    mockDriver.releaseAdvisoryLock.mockResolvedValue(undefined);
    recordExecuted([]);
  });

  it("passes the runner's AdvisoryLockError to a listener added before connect()", async () => {
    mockDriver.acquireAdvisoryLock.mockResolvedValue(false);
    const cli = new MigrationCli([new CreateUsers()], options);
    const events = collect(cli);
    await cli.connect();

    const thrown = await cli.execute("migrate:run").catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(AdvisoryLockError);
    expect(events).toEqual([{ error: thrown, direction: "up" }]);
  });

  it("passes a failed migration to a listener added after connect()", async () => {
    const failure = new Error("syntax error at or near FOO");
    const cli = new MigrationCli([new Broken(failure)], options);
    await cli.connect();
    const events = collect(cli);

    const results = await cli.execute("migrate:run");

    expect(results).toEqual([
      { name: "Broken", direction: "up", success: false, error: "syntax error at or near FOO" },
    ]);
    expect(events).toEqual([{ error: failure, direction: "up", migration: "Broken" }]);
  });

  it("passes a failed rollback as down", async () => {
    recordExecuted(["Broken"]);
    const failure = new Error("cannot drop table");
    const cli = new MigrationCli([new Broken(failure)], options);
    const events = collect(cli);
    await cli.connect();

    const results = await cli.execute("migrate:rollback");

    expect(results).toEqual([
      { name: "Broken", direction: "down", success: false, error: "cannot drop table" },
    ]);
    expect(events).toEqual([{ error: failure, direction: "down", migration: "Broken" }]);
  });

  it("emits nothing when every migration succeeds", async () => {
    const cli = new MigrationCli([new CreateUsers()], options);
    const events = collect(cli);
    await cli.connect();

    const results = await cli.execute("migrate:run");

    expect(results).toEqual([{ name: "CreateUsers", direction: "up", success: true }]);
    expect(events).toEqual([]);
  });

  it("calls a once() listener for the next error only and stops calling one removed with off()", async () => {
    mockDriver.acquireAdvisoryLock.mockResolvedValue(false);
    const first = jest.fn();
    const removed = jest.fn();
    const kept = jest.fn();
    const cli = new MigrationCli([new CreateUsers()], options);
    cli.once("error", first).on("error", removed).on("error", kept).off("error", removed);
    await cli.connect();

    await expect(cli.execute("migrate:run")).rejects.toBeInstanceOf(AdvisoryLockError);
    await expect(cli.execute("migrate:run")).rejects.toBeInstanceOf(AdvisoryLockError);

    expect(first).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(2);
  });

  it("logs a listener that throws as a MigrationCli warning and runs the next one", async () => {
    mockDriver.acquireAdvisoryLock.mockResolvedValue(false);
    const next = jest.fn();
    const cli = new MigrationCli([new CreateUsers()], options);
    cli
      .on("error", () => {
        throw new Error("listener bug");
      })
      .on("error", next);
    const warn = jest.spyOn((cli as any).logger, "warn").mockImplementation(() => {});
    await cli.connect();

    await expect(cli.execute("migrate:run")).rejects.toBeInstanceOf(AdvisoryLockError);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('MigrationCli "error" listener threw: listener bug');
    expect(next).toHaveBeenCalledTimes(1);
  });
});
