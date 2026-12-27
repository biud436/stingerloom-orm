/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:check` replays the migration history on an empty database,
 * compares the schema it builds with the entities, and reverts it (SQLite).
 *
 * A migration history was only ever applied to the database it was written
 * against, so a migration that drifted from the entities, or a down() that
 * did not undo its up(), surfaced on the next database it ran on.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, PrimaryGeneratedColumn } from "../../../src";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { OrmError } from "../../../src/errors/OrmError";
import { OrmErrorCode } from "../../../src/errors/OrmErrorCode";
import { Migration, MigrationContext } from "../../../src/migration";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { Logger } from "../../../src/utils/Logger";
import { resetMetadata } from "../helpers/test-connection";

function entities(): any[] {
  @Entity({ name: "chk_author" })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
  }
  return [Author];
}

/** A migration that runs the given statements. */
function migration(name: string, up: string[], down: string[]): Migration {
  return new (class extends Migration {
    get name() {
      return name;
    }
    async up(ctx: MigrationContext) {
      for (const statement of up) await ctx.query(statement);
    }
    async down(ctx: MigrationContext) {
      for (const statement of down) await ctx.query(statement);
    }
  })();
}

describe("[Integration] SQLite: migrate:check", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mcheck-"));
  });

  afterEach(() => {
    resetMetadata();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The statements migrate:generate writes for the entities on an empty database. */
  async function generated(): Promise<{ up: string[]; down: string[] }> {
    resetMetadata();
    const cli = new MigrationCli([], { type: "sqlite", database: ":memory:", entities: entities(), logging: false } as any);
    await cli.connect();
    cli.setGenerateOptions({ outputDir: path.join(dir, "generated") });
    try {
      return ((await cli.execute("migrate:generate")) as any).sql;
    } finally {
      await cli.close();
    }
  }

  /** Runs migrate:check, and lists the tables it left. */
  async function check(migrations: Migration[], database = ":memory:") {
    resetMetadata();
    const cli = new MigrationCli(migrations, { type: "sqlite", database, entities: entities(), logging: false } as any);
    await cli.connect();
    try {
      const result = (await cli.execute("migrate:check")) as any;
      const conn = await DatabaseClient.getInstance().getConnection();
      const tables = ((await conn.query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )) as any[]).map((row) => row.name);
      return { result, tables };
    } finally {
      await cli.close();
    }
  }

  it("passes for a history that builds the entities' schema and reverts cleanly", async () => {
    const { up, down } = await generated();

    const { result, tables } = await check([migration("create_authors", up, down)]);

    expect(result.ok).toBe(true);
    expect(result.applied.map((r: any) => [r.name, r.success])).toEqual([["create_authors", true]]);
    expect(result.differences).toEqual([]);
    expect(result.reverted.map((r: any) => [r.name, r.direction, r.success])).toEqual([
      ["create_authors", "down", true],
    ]);
    expect(result.remainingTables).toEqual([]);
    // The tracking table is dropped too, so the database is empty again.
    expect(tables).toEqual([]);
  });

  it("reports the statements a history is missing", async () => {
    const createWithoutName = migration(
      "create_authors",
      ['CREATE TABLE "chk_author" ("id" INTEGER PRIMARY KEY AUTOINCREMENT)'],
      ['DROP TABLE "chk_author"'],
    );

    const { result } = await check([createWithoutName]);

    expect(result.ok).toBe(false);
    expect(result.differences).toEqual([expect.stringMatching(/ALTER TABLE "chk_author" ADD COLUMN "name"/)]);
    // It still reverts what it applied.
    expect(result.reverted.map((r: any) => r.success)).toEqual([true]);
    expect(result.remainingTables).toEqual([]);
  });

  it("fails when a down() leaves a table behind", async () => {
    const { up } = await generated();

    const { result, tables } = await check([migration("create_authors", up, [])]);

    expect(result.ok).toBe(false);
    expect(result.differences).toEqual([]);
    expect(result.remainingTables).toEqual(["chk_author"]);
    // The tracking table stays as well, showing what was left.
    expect(tables).toEqual(["__migrations", "chk_author"]);
  });

  it("sees a table whose name begins with sqlite", async () => {
    const { up, down } = await generated();

    const { result } = await check([
      migration("create_authors", [...up, "CREATE TABLE sqlitejobs (id INTEGER PRIMARY KEY)"], down),
    ]);

    expect(result.ok).toBe(false);
    expect(result.remainingTables).toEqual(["sqlitejobs"]);
  });

  it("warns about a primary key the migrations build differently", async () => {
    const lines: string[] = [];
    Logger.setOutput((message) => lines.push(message));
    try {
      await check([
        migration(
          "create_authors",
          ['CREATE TABLE "chk_author" (id INT NOT NULL, name VARCHAR(40) NOT NULL, PRIMARY KEY (id, name))'],
          ['DROP TABLE "chk_author"'],
        ),
      ]);
    } finally {
      Logger.reset();
    }

    expect(lines).toContainEqual(
      expect.stringContaining(
        'The primary key of "chk_author" is on (id, name) in the database, and Author declares it on (id).',
      ),
    );
  });

  it("stops at a failed migration and reverts the ones before it", async () => {
    const { up, down } = await generated();
    const broken = migration("broken", ["SELECT * FROM missing_table"], []);

    const { result, tables } = await check([migration("create_authors", up, down), broken]);

    expect(result.ok).toBe(false);
    expect(result.applied.map((r: any) => [r.name, r.success])).toEqual([
      ["create_authors", true],
      ["broken", false],
    ]);
    expect(result.differences).toEqual([]);
    expect(result.reverted.map((r: any) => [r.name, r.success])).toEqual([["create_authors", true]]);
    expect(tables).toEqual([]);
  });

  it("refuses a database that holds a table", async () => {
    const database = path.join(dir, "in-use.sqlite");
    resetMetadata();
    const setup = new MigrationCli([], { type: "sqlite", database, entities: [], logging: false } as any);
    await setup.connect();
    await (await DatabaseClient.getInstance().getConnection()).query('CREATE TABLE "orders" ("id" INTEGER)');
    await setup.close();

    const { up, down } = await generated();
    const error = await check([migration("create_authors", up, down)], database).catch((e) => e);

    expect(error).toBeInstanceOf(OrmError);
    expect(error.code).toBe(OrmErrorCode.INVALID_CONFIG);
    expect(error.message).toContain('has 1 table(s): orders');
  });
});
