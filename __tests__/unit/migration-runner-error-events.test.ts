/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  MigrationErrorEvent,
  MigrationRunner,
} from "../../src/migration/MigrationRunner";
import { Migration, MigrationContext } from "../../src/migration/Migration";
import { AdvisoryLockError } from "../../src/errors/AdvisoryLockError";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

class TestMigrationRunner extends MigrationRunner {
  protected wrapIdentifier(name: string): string {
    return `"${name}"`;
  }
  protected autoIncrementPkDefinition(): string {
    return "INTEGER PRIMARY KEY AUTOINCREMENT";
  }
}

/** A driver without runInTransaction, so migrations run statement by statement. */
function createDriver(overrides: Record<string, unknown> = {}) {
  return {
    acquireAdvisoryLock: jest.fn().mockResolvedValue(true),
    releaseAdvisoryLock: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

/** A query runner whose tracking table records `executed` as already run. */
function createQueryRunner(
  executed: string[] = [],
  fail?: (sql: string) => Error | undefined,
) {
  return {
    query: jest.fn(async (sql: string) => {
      const error = fail?.(sql);
      if (error) throw error;
      if (sql.startsWith("SELECT")) return executed.map((name) => ({ name }));
      return {};
    }),
  };
}

class CreateTable extends Migration {
  get name() {
    return "001_create_table";
  }
  async up(ctx: MigrationContext) {
    await ctx.query("CREATE TABLE t (id INT)");
  }
  async down(ctx: MigrationContext) {
    await ctx.query("DROP TABLE t");
  }
}

class Broken extends Migration {
  constructor(private readonly error: Error) {
    super();
  }
  get name() {
    return "002_broken";
  }
  async up(): Promise<void> {
    throw this.error;
  }
  async down(): Promise<void> {
    throw this.error;
  }
}

function collect(runner: MigrationRunner): MigrationErrorEvent[] {
  const events: MigrationErrorEvent[] = [];
  runner.on("error", (event) => {
    events.push(event);
  });
  return events;
}

describe("MigrationRunner error events", () => {
  describe("the advisory lock", () => {
    it("reports an AdvisoryLockError from runAll() and still throws it", async () => {
      const driver = createDriver({
        acquireAdvisoryLock: jest.fn().mockResolvedValue(false),
      });
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        driver,
        createQueryRunner(),
        { lockTimeoutMs: 5 },
      );
      const events = collect(runner);

      const thrown = await runner.runAll().catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(AdvisoryLockError);
      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(thrown);
      expect(events[0].direction).toBe("up");
      expect(events[0].migration).toBeUndefined();
      expect(driver.releaseAdvisoryLock).not.toHaveBeenCalled();
    });

    it.each([
      ["rollback", (r: MigrationRunner) => r.rollback()],
      ["revertLast", (r: MigrationRunner) => r.revertLast()],
    ])("reports an AdvisoryLockError from %s() as down", async (_name, call) => {
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver({ acquireAdvisoryLock: jest.fn().mockResolvedValue(false) }),
        createQueryRunner(["001_create_table"]),
      );
      const events = collect(runner);

      await expect(call(runner)).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(events).toHaveLength(1);
      expect(events[0].error).toBeInstanceOf(AdvisoryLockError);
      expect(events[0].direction).toBe("down");
    });

    it("reports a lock acquisition that fails for another reason as that error", async () => {
      const lost = new Error("Connection terminated unexpectedly");
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver({ acquireAdvisoryLock: jest.fn().mockRejectedValue(lost) }),
        createQueryRunner(),
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(lost);

      expect(events.map((e) => e.error)).toEqual([lost]);
    });

    it("reports a failed release after a failed step, and throws the release error", async () => {
      const tableError = new Error("permission denied for schema public");
      const releaseError = new Error("release failed");
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver({
          releaseAdvisoryLock: jest.fn().mockRejectedValue(releaseError),
        }),
        createQueryRunner([], (sql) =>
          sql.startsWith("CREATE TABLE IF NOT EXISTS") ? tableError : undefined,
        ),
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(releaseError);

      expect(events.map((e) => e.error)).toEqual([tableError, releaseError]);
    });
  });

  describe("failures outside a migration", () => {
    it("reports a tracking table that cannot be created, throws it and releases the lock", async () => {
      const tableError = new Error("permission denied for schema public");
      const driver = createDriver();
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        driver,
        createQueryRunner([], (sql) =>
          sql.startsWith("CREATE TABLE IF NOT EXISTS") ? tableError : undefined,
        ),
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(tableError);

      expect(events).toEqual([{ error: tableError, direction: "up" }]);
      expect(driver.releaseAdvisoryLock).toHaveBeenCalledTimes(1);
    });

    it("reports a beforeAll hook that throws once", async () => {
      const hookError = new Error("beforeAll failed");
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver(),
        createQueryRunner(),
        {
          hooks: {
            beforeAll() {
              throw hookError;
            },
          },
        },
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(hookError);

      expect(events).toEqual([{ error: hookError, direction: "up" }]);
    });

    it("reports the migration's error and an onError hook that throws, once each", async () => {
      const migrationError = new Error("syntax error at or near FOO");
      const hookError = new Error("alert service down");
      const runner = new TestMigrationRunner(
        [new Broken(migrationError)],
        createDriver(),
        createQueryRunner(),
        {
          hooks: {
            onError() {
              throw hookError;
            },
          },
        },
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(hookError);

      expect(events).toEqual([
        { error: migrationError, direction: "up", migration: "002_broken" },
        { error: hookError, direction: "up" },
      ]);
    });
  });

  describe("failed migrations", () => {
    it("reports a migration that throws in runAll() while returning the failed result", async () => {
      const migrationError = new Error("syntax error at or near FOO");
      const runner = new TestMigrationRunner(
        [new CreateTable(), new Broken(migrationError)],
        createDriver(),
        createQueryRunner(),
      );
      const events = collect(runner);

      const results = await runner.runAll();

      expect(results.map((r) => r.success)).toEqual([true, false]);
      expect(events).toEqual([
        { error: migrationError, direction: "up", migration: "002_broken" },
      ]);
    });

    it("reports a migration that fails in runDown() as down", async () => {
      const migrationError = new Error("cannot drop table");
      const runner = new TestMigrationRunner(
        [],
        createDriver(),
        createQueryRunner(),
      );
      const events = collect(runner);

      const result = await runner.runDown(new Broken(migrationError));

      expect(result.success).toBe(false);
      expect(events).toEqual([
        { error: migrationError, direction: "down", migration: "002_broken" },
      ]);
    });

    it("passes an error-shaped object from another realm through unchanged", async () => {
      const foreign = { message: "SQLITE_ERROR: no such table: t", code: "SQLITE_ERROR" };
      const runner = new TestMigrationRunner(
        [new Broken(foreign as unknown as Error)],
        createDriver(),
        createQueryRunner(),
      );
      const events = collect(runner);

      await runner.runAll();

      expect(events[0].error).toBe(foreign);
    });

    it.each([
      ["up", 'INSERT INTO "__migrations"', (r: MigrationRunner) => r.runUp(new CreateTable())],
      ["down", 'DELETE FROM "__migrations"', (r: MigrationRunner) => r.runDown(new CreateTable())],
    ] as const)(
      "reports a tracking row that cannot be written outside a transaction (%s) and calls onError",
      async (direction, trackingSql, call) => {
        const trackError = new Error("disk full");
        const hooks = { afterEach: jest.fn(), onError: jest.fn() };
        const runner = new TestMigrationRunner(
          [new CreateTable()],
          createDriver(),
          createQueryRunner([], (sql) => (sql.startsWith(trackingSql) ? trackError : undefined)),
          { hooks },
        );
        const events = collect(runner);
        const logError = jest
          .spyOn((runner as any).logger, "error")
          .mockImplementation(() => {});

        const result = await call(runner);

        expect(result).toEqual({
          name: "001_create_table",
          direction,
          success: false,
          error: "Tracking failed: disk full",
        });
        expect(events).toEqual([
          { error: trackError, direction, migration: "001_create_table" },
        ]);
        expect(hooks.onError).toHaveBeenCalledTimes(1);
        expect(hooks.onError.mock.calls[0][0]).toBeInstanceOf(CreateTable);
        expect(hooks.onError.mock.calls[0][1]).toBe(trackError);
        expect(hooks.afterEach).not.toHaveBeenCalled();
        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toMatch(/^CRITICAL: Migration "001_create_table" /);
      },
    );

    it.each([
      ["rollback", (r: MigrationRunner) => r.rollback()],
      ["revertLast", (r: MigrationRunner) => r.revertLast()],
    ])(
      "reports a recorded migration that is not registered in %s() as MIGRATION_NOT_FOUND",
      async (_name, call) => {
        const runner = new TestMigrationRunner(
          [],
          createDriver(),
          createQueryRunner(["001_gone"]),
        );
        const events = collect(runner);

        const outcome = await call(runner);

        const result = Array.isArray(outcome) ? outcome[0] : outcome;
        expect(result).toEqual({
          name: "001_gone",
          direction: "down",
          success: false,
          error: 'Migration "001_gone" not found in registered migrations.',
        });
        expect(events).toHaveLength(1);
        expect(events[0].error).toBeInstanceOf(OrmError);
        expect((events[0].error as OrmError).code).toBe(
          OrmErrorCode.MIGRATION_NOT_FOUND,
        );
        expect(events[0].error.message).toBe(result!.error);
        expect(events[0]).toMatchObject({
          direction: "down",
          migration: "001_gone",
        });
      },
    );

    it("emits nothing when every migration succeeds", async () => {
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver(),
        createQueryRunner(),
      );
      const events = collect(runner);

      await runner.runAll();
      await runner.rollback();

      expect(events).toEqual([]);
    });
  });

  describe("listeners", () => {
    function lockedRunner() {
      return new TestMigrationRunner(
        [new CreateTable()],
        createDriver({ acquireAdvisoryLock: jest.fn().mockResolvedValue(false) }),
        createQueryRunner(),
      );
    }

    it("awaits an async listener before the method settles", async () => {
      const runner = lockedRunner();
      let finished = false;
      runner.on("error", async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        finished = true;
      });

      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(finished).toBe(true);
    });

    it("logs a listener that throws, keeps the original error and runs the rest", async () => {
      const runner = lockedRunner();
      const warn = jest
        .spyOn((runner as any).logger, "warn")
        .mockImplementation(() => undefined);
      const after = jest.fn();
      runner.on("error", () => {
        throw new Error("listener bug");
      });
      runner.on("error", async () => {
        throw new Error("async listener bug");
      });
      runner.on("error", after);

      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(after).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0][0]).toContain("listener bug");
      expect(warn.mock.calls[1][0]).toContain("async listener bug");
    });

    it("stops calling a listener removed with off()", async () => {
      const runner = lockedRunner();
      const listener = jest.fn();
      expect(runner.on("error", listener)).toBe(runner);
      expect(runner.off("error", listener)).toBe(runner);

      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(listener).not.toHaveBeenCalled();
    });

    it("calls a once() listener for the next error only", async () => {
      const runner = lockedRunner();
      const listener = jest.fn();
      expect(runner.once("error", listener)).toBe(runner);

      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);
      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("removes a once() listener with off() before it fires", async () => {
      const runner = lockedRunner();
      const listener = jest.fn();
      runner.once("error", listener);
      runner.off("error", listener);

      await expect(runner.runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

      expect(listener).not.toHaveBeenCalled();
    });

    it("reports the same error object again on a later run", async () => {
      const lost = new Error("Connection terminated unexpectedly");
      const runner = new TestMigrationRunner(
        [new CreateTable()],
        createDriver({ acquireAdvisoryLock: jest.fn().mockRejectedValue(lost) }),
        createQueryRunner(),
      );
      const events = collect(runner);

      await expect(runner.runAll()).rejects.toBe(lost);
      await expect(runner.runAll()).rejects.toBe(lost);

      expect(events).toHaveLength(2);
    });
  });
});
