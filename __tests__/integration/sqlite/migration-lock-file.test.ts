/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The SQLite migration lock holds across connections and processes.
 *
 * SQLite has no advisory locks, and the driver granted every lock without
 * taking one, so two processes migrating one database file ran the same
 * migrations side by side. The lock is now held in a file beside the
 * database with an exclusive transaction, which SQLite grants to one
 * connection at a time in any process and the operating system releases
 * when the process exits.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SqliteConnector } from "../../../src/dialects/sqlite/SqliteConnector";
import { SqliteDriver } from "../../../src/dialects/sqlite/SqliteDriver";
import { lockFilePath } from "../../../src/dialects/sqlite/SqliteFileLock";
import { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { AdvisoryLockError } from "../../../src/errors/AdvisoryLockError";
import { Migration, MigrationContext, SqliteMigrationRunner } from "../../../src/migration";

const LOCK_ID = "stingerloom_migration_lock";

/** A migration that waits for the test to let it finish. */
class CreateItems extends Migration {
  static gate: Promise<void> = Promise.resolve();
  static runs = 0;
  async up(ctx: MigrationContext): Promise<void> {
    CreateItems.runs++;
    await CreateItems.gate;
    await ctx.query('CREATE TABLE "lock_items" ("id" INTEGER PRIMARY KEY)');
  }
  async down(ctx: MigrationContext): Promise<void> {
    await ctx.query('DROP TABLE "lock_items"');
  }
}

/**
 * Starts a process that opens `file` and holds an exclusive transaction on
 * it until it is killed. Resolves once the lock is held.
 */
function holdInOtherProcess(file: string): Promise<ChildProcess> {
  const script = `
    const file = process.argv[1];
    let db;
    if (process.env.STINGERLOOM_TEST_SQLITE_MODULE === "node:sqlite") {
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(file);
    } else {
      const Database = require(process.env.BETTER_SQLITE3_PATH);
      db = new Database(file);
    }
    db.exec("BEGIN EXCLUSIVE");
    process.stdout.write("held\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script, file], {
    env: { ...process.env, BETTER_SQLITE3_PATH: require.resolve("better-sqlite3") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.stdout!.on("data", (chunk) => {
      if (String(chunk).includes("held")) resolve(child);
    });
    child.on("exit", (code) => reject(new Error(`lock holder exited with ${code}: ${stderr}`)));
  });
}

describe("[Integration] SQLite: migration lock across connections and processes", () => {
  let dir: string;
  let database: string;
  const connectors: SqliteConnector[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingerloom-lock-"));
    database = path.join(dir, "app.db");
    CreateItems.gate = Promise.resolve();
    CreateItems.runs = 0;
  });

  afterEach(async () => {
    for (const connector of connectors.splice(0)) await connector.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function runner(lockTimeoutMs: number, db = database): Promise<SqliteMigrationRunner> {
    const connector = new SqliteConnector();
    await connector.connect({ type: "sqlite", database: db, logging: false } as DatabaseClientOptions);
    connectors.push(connector);
    return new SqliteMigrationRunner(
      [new CreateItems()],
      new SqliteDriver(connector),
      { query: (sql: string) => connector.query(sql) },
      { lockTimeoutMs },
    );
  }

  it("keeps a second connection out while the first is migrating", async () => {
    let finish!: () => void;
    CreateItems.gate = new Promise((resolve) => (finish = resolve));
    const first = (await runner(1000)).runAll();
    while (CreateItems.runs === 0) await new Promise((r) => setTimeout(r, 5));

    await expect((await runner(150)).runAll()).rejects.toBeInstanceOf(AdvisoryLockError);

    finish();
    expect((await first).map((r) => r.success)).toEqual([true]);
    // The lock is free again, and the migration is already recorded.
    expect(await (await runner(150)).runAll()).toEqual([]);
    expect(CreateItems.runs).toBe(1);
  });

  it("lets a waiting connection in once the holder finishes", async () => {
    let finish!: () => void;
    CreateItems.gate = new Promise((resolve) => (finish = resolve));
    const first = (await runner(1000)).runAll();
    while (CreateItems.runs === 0) await new Promise((r) => setTimeout(r, 5));

    const second = (await runner(5000)).runAll();
    setTimeout(finish, 200);
    await first;
    expect(await second).toEqual([]);
    expect(CreateItems.runs).toBe(1);
  });

  it("keeps the runner out while another process holds the lock, and lets it in once that process dies", async () => {
    const holder = await holdInOtherProcess(lockFilePath(database, LOCK_ID));
    try {
      await expect((await runner(150)).runAll()).rejects.toBeInstanceOf(AdvisoryLockError);
      expect(CreateItems.runs).toBe(0);
    } finally {
      const exited = new Promise((resolve) => holder.once("exit", resolve));
      holder.kill("SIGKILL");
      await exited;
    }
    // The operating system released the lock with the process.
    expect((await (await runner(2000)).runAll()).map((r) => r.success)).toEqual([true]);
  });

  it("keeps the lock file after release", async () => {
    await (await runner(150)).runAll();
    expect(fs.existsSync(lockFilePath(database, LOCK_ID))).toBe(true);
  });

  it("takes no file for an in-memory database", async () => {
    expect((await (await runner(150, ":memory:")).runAll()).map((r) => r.success)).toEqual([true]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
