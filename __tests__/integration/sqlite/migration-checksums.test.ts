/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The migration runner records a checksum of each migration it applies and
 * warns when an applied migration has changed since (SQLite :memory:).
 *
 * The tracking table held only names, so a migration edited after it ran
 * went unnoticed: the database kept the old version, and nothing said so.
 * The checksum covers the source of `up()` and `down()`. A mismatch is a
 * warning, not an error. A tracking table from before checksums gets the
 * column, and its rows are filled in on the next run.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import { SqliteConnector } from "../../../src/dialects/sqlite/SqliteConnector";
import { SqliteDriver } from "../../../src/dialects/sqlite/SqliteDriver";
import { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { Logger } from "../../../src/utils/Logger";
import { Migration, MigrationContext, SqliteMigrationRunner } from "../../../src/migration";

class AddItems extends Migration {
  get name() {
    return "add_items";
  }
  async up(ctx: MigrationContext): Promise<void> {
    await ctx.query('CREATE TABLE "ck_items" ("id" INTEGER PRIMARY KEY)');
  }
  async down(ctx: MigrationContext): Promise<void> {
    await ctx.query('DROP TABLE "ck_items"');
  }
}

/** The same migration, edited after it was applied. */
class AddItemsEdited extends Migration {
  get name() {
    return "add_items";
  }
  async up(ctx: MigrationContext): Promise<void> {
    await ctx.query('CREATE TABLE "ck_items" ("id" INTEGER PRIMARY KEY, "label" TEXT)');
  }
  async down(ctx: MigrationContext): Promise<void> {
    await ctx.query('DROP TABLE "ck_items"');
  }
}

class AddTags extends Migration {
  get name() {
    return "add_tags";
  }
  async up(ctx: MigrationContext): Promise<void> {
    await ctx.query('CREATE TABLE "ck_tags" ("id" INTEGER PRIMARY KEY)');
  }
  async down(ctx: MigrationContext): Promise<void> {
    await ctx.query('DROP TABLE "ck_tags"');
  }
}

describe("[Integration] SQLite: migration checksums", () => {
  let connector: SqliteConnector;
  let warnings: string[];

  beforeEach(async () => {
    connector = new SqliteConnector();
    await connector.connect({ type: "sqlite", database: ":memory:", logging: false } as DatabaseClientOptions);
    warnings = [];
    Logger.setOutput((line) => {
      if (line.includes(" WARN ")) warnings.push(line);
    });
  });

  afterEach(async () => {
    Logger.reset();
    await connector.close();
  });

  const runner = (...migrations: Migration[]) =>
    new SqliteMigrationRunner(migrations, new SqliteDriver(connector), {
      query: (sql: string) => connector.query(sql),
    });
  const rows = async () =>
    (await connector.query(`SELECT "name", "checksum" FROM "__migrations" ORDER BY "id"`)) as any[];
  const changedWarnings = () => warnings.filter((w) => w.includes("changed after it was applied"));

  it("records a checksum with each applied migration", async () => {
    await runner(new AddItems(), new AddTags()).runAll();
    const recorded = await rows();
    expect(recorded.map((r) => r.name)).toEqual(["add_items", "add_tags"]);
    for (const row of recorded) expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(recorded[0].checksum).not.toBe(recorded[1].checksum);
  });

  it("warns when an applied migration has changed, and still runs the pending ones", async () => {
    await runner(new AddItems()).runAll();
    const before = await rows();

    const results = await runner(new AddItemsEdited(), new AddTags()).runAll();

    expect(results.map((r) => [r.name, r.success])).toEqual([["add_tags", true]]);
    expect(changedWarnings()).toHaveLength(1);
    expect(changedWarnings()[0]).toContain('Migration "add_items" changed after it was applied');
    // The recorded checksum stays that of the version that ran.
    expect((await rows())[0]).toEqual(before[0]);
  });

  it("does not warn when nothing changed", async () => {
    await runner(new AddItems()).runAll();
    await runner(new AddItems(), new AddTags()).runAll();
    await runner(new AddItems(), new AddTags()).status();
    expect(changedWarnings()).toEqual([]);
  });

  it("warns from status() and before reverting a changed migration", async () => {
    await runner(new AddItems()).runAll();

    await runner(new AddItemsEdited()).status();
    expect(changedWarnings()).toHaveLength(1);

    const reverted = await runner(new AddItemsEdited()).rollback();
    expect(reverted.map((r) => r.success)).toEqual([true]);
    expect(changedWarnings()).toHaveLength(2);
  });

  it("adds the column to a tracking table from before checksums and fills its rows on the next run", async () => {
    // The tracking table and a row as an earlier version wrote them.
    await connector.query(
      `CREATE TABLE "__migrations" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" VARCHAR(255) NOT NULL UNIQUE, "executed_at" TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
    );
    await connector.query(`INSERT INTO "__migrations" ("name") VALUES ('add_items')`);
    await connector.query('CREATE TABLE "ck_items" ("id" INTEGER PRIMARY KEY)');

    // status() adds the column but leaves the row as it is.
    await runner(new AddItems()).status();
    expect(await rows()).toEqual([{ name: "add_items", checksum: null }]);

    const results = await runner(new AddItems(), new AddTags()).runAll();
    expect(results.map((r) => r.name)).toEqual(["add_tags"]);
    const recorded = await rows();
    expect(recorded[0].checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(changedWarnings()).toEqual([]);

    // The filled-in checksum is the one an edit is compared with.
    await runner(new AddItemsEdited(), new AddTags()).runAll();
    expect(changedWarnings()).toHaveLength(1);
  });

  it("accepts the current version once its checksum is set to NULL", async () => {
    await runner(new AddItems()).runAll();
    await connector.query(`UPDATE "__migrations" SET "checksum" = NULL WHERE "name" = 'add_items'`);

    await runner(new AddItemsEdited()).runAll();
    await runner(new AddItemsEdited()).runAll();
    expect(changedWarnings()).toEqual([]);
  });
});
