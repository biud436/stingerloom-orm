/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` creates the indexes an entity adds to a table that
 * already exists, the way `synchronize` does on the same table.
 *
 * It used to compare an existing table column by column only: adding
 * `@Index()`, `@UniqueIndex` or an owning `@OneToOne` (whose join column gets
 * a unique index) printed "No schema changes detected", or wrote the new
 * column without its index, while `synchronize` created it. A project that
 * deploys with migrations ran without the index, or without the uniqueness
 * it declared.
 *
 * Each case boots the old entities with `synchronize`, generates a migration
 * for the new ones through the CLI, applies it, and checks the database.
 * SQLite cannot add a foreign key constraint to an existing table, so the
 * constraints are covered by the MySQL / PostgreSQL test of the same name.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  DiscriminatorColumn,
  Entity,
  Index,
  Inheritance,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  SnakeNamingStrategy,
  UniqueIndex,
} from "../../../src";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "../helpers/test-connection";

/** Owner and Item as first deployed: no index, no relation. */
function v1(): any[] {
  @Entity({ name: "mgei_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgei_item" })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
  }

  return [Owner, Item];
}

/** Item gained three indexes and two relations. */
function v2(): any[] {
  @Entity({ name: "mgei_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgei_item" })
  @Index(["code", "qty"])
  @UniqueIndex(["code"])
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
    @OneToOne(() => Owner)
    @RelationColumn({ name: "main_owner_id" })
    mainOwner!: Owner;
  }

  return [Owner, Item];
}

const V2_INDEXES = [
  "INDEX_mgei_item_code",
  "idx_mgei_item_code_qty",
  "uq_mgei_item_code",
  "uq_mgei_item_main_owner_id",
];

describe("[Integration] SQLite: migrate:generate adds indexes to existing tables", () => {
  let dir: string;
  let lines: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgei-"));
    lines = [];
    Logger.setOutput((message) => lines.push(message));
  });

  afterEach(() => {
    Logger.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const options = (name = "db") => ({
    type: "sqlite",
    database: path.join(dir, `${name}.sqlite`),
  });

  async function boot(
    entities: () => any[],
    db = "db",
    extra: object = {},
  ): Promise<void> {
    resetMetadata();
    const conn = await createTestConnection(
      { ...options(db), ...extra, synchronize: true, logging: false } as any,
      () => ({ entities: entities() }),
    );
    await conn.cleanup();
  }

  async function generate(
    entities: () => any[],
    db = "db",
    extra: object = {},
  ): Promise<{ up: string[]; down: string[]; filePath: string }> {
    resetMetadata();
    const cli = new MigrationCli([], {
      ...options(db),
      ...extra,
      entities: entities(),
      synchronize: false,
      logging: false,
    } as any);
    await cli.connect();
    cli.setGenerateOptions({ outputDir: path.join(dir, "migrations") });
    try {
      const result = (await cli.execute("migrate:generate")) as any;
      return { ...result.sql, filePath: result.filePath };
    } finally {
      await cli.close();
    }
  }

  /** Runs statements on a plain connection, then reads with it. */
  async function run<R>(
    statements: string[],
    read: (query: (sql: string) => Promise<any[]>) => Promise<R>,
    db = "db",
  ): Promise<R> {
    resetMetadata();
    const conn = await createTestConnection(
      { ...options(db), synchronize: false, logging: false } as any,
      () => ({ entities: [] }),
    );
    try {
      // Through the driver, outside any transaction: a migration that
      // recreates a SQLite table opens its own.
      const query = async (sql: string) =>
        (await conn.em.getDriver()!.executeRaw(sql)) as unknown as any[];
      for (const statement of statements) await query(statement);
      return await read(query);
    } finally {
      await conn.cleanup();
    }
  }

  const indexNames = (table: string) => async (query: (sql: string) => Promise<any[]>) =>
    (
      await query(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${table}' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name`,
      )
    ).map((row) => row.name as string);

  const columnNames = (table: string) => async (query: (sql: string) => Promise<any[]>) =>
    (await query(`PRAGMA table_info("${table}")`)).map((row) => row.name as string);

  it("writes the indexes and relation columns the entity adds, recreating the table for the constraints", async () => {
    await boot(v1);

    const { up, filePath } = await generate(v2);

    expect(filePath).not.toBe("");
    // SQLite declares a foreign key only in CREATE TABLE, so the relations'
    // columns and constraints come with a new table.
    expect(
      up.find((statement) => statement.startsWith(`CREATE TABLE "__stingerloom_rebuild_mgei_item"`)),
    ).toMatch(/"owner_id" INTEGER NULL, "main_owner_id" INTEGER NULL, CONSTRAINT .*FOREIGN KEY \("owner_id"\).*FOREIGN KEY \("main_owner_id"\)/);
    expect(up).toEqual(
      expect.arrayContaining([
        `DROP TABLE "mgei_item"`,
        `CREATE INDEX IF NOT EXISTS "INDEX_mgei_item_code" ON "mgei_item" ("code")`,
        `CREATE INDEX IF NOT EXISTS "idx_mgei_item_code_qty" ON "mgei_item" ("code", "qty")`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "uq_mgei_item_code" ON "mgei_item" ("code")`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "uq_mgei_item_main_owner_id" ON "mgei_item" ("main_owner_id")`,
      ]),
    );
    expect(await run(up, indexNames("mgei_item"))).toEqual([...V2_INDEXES].sort());
  });

  it("finds nothing more to write once the migration ran", async () => {
    await boot(v1);
    const { up } = await generate(v2);
    await run(up, async () => undefined);
    lines.length = 0;

    const again = await generate(v2);

    expect(again.filePath).toBe("");
    expect(lines.some((l) => l.includes("No schema changes detected"))).toBe(true);
  });

  it("enforces the unique indexes it created", async () => {
    await boot(v1);
    const { up } = await generate(v2);

    const failure = await run(up, async (query) => {
      await query(`INSERT INTO "mgei_owner" ("id") VALUES (1)`);
      await query(
        `INSERT INTO "mgei_item" ("code", "qty", "main_owner_id") VALUES ('a', 1, 1)`,
      );
      try {
        await query(
          `INSERT INTO "mgei_item" ("code", "qty", "main_owner_id") VALUES ('b', 1, 1)`,
        );
        return undefined;
      } catch (error) {
        return error;
      }
    });

    expect(String((failure as Error | undefined)?.message)).toMatch(/UNIQUE constraint failed/);
  });

  it("removes the indexes before the columns in down()", async () => {
    await boot(v1);
    const { up, down } = await generate(v2);
    await run(up, async () => undefined);

    // SQLite refuses to drop an indexed column, so the order is what lets
    // down() run at all.
    const after = await run(down, async (query) => ({
      indexes: await indexNames("mgei_item")(query),
      columns: await columnNames("mgei_item")(query),
    }));

    expect(after).toEqual({ indexes: [], columns: ["id", "code", "qty"] });
  });

  it("creates the same indexes synchronize creates", async () => {
    await boot(v2, "synced");
    const synced = await run([], indexNames("mgei_item"), "synced");

    await boot(v1);
    const { up } = await generate(v2);
    const migrated = await run(up, indexNames("mgei_item"));

    expect(migrated).toEqual(synced);
    // And synchronize finds nothing to add on the migrated database.
    await boot(v2);
    expect(await run([], indexNames("mgei_item"))).toEqual(synced);
  });

  it("writes nothing for a table synchronize already indexed", async () => {
    await boot(v2);
    lines.length = 0;

    const { filePath } = await generate(v2);

    expect(filePath).toBe("");
  });

  it("writes only the index the database lacks", async () => {
    await boot(v2);
    await run([`DROP INDEX "idx_mgei_item_code_qty"`], async () => undefined);

    const { up, down } = await generate(v2);

    expect(up).toEqual([
      `CREATE INDEX IF NOT EXISTS "idx_mgei_item_code_qty" ON "mgei_item" ("code", "qty")`,
    ]);
    expect(down).toEqual([`DROP INDEX IF EXISTS "idx_mgei_item_code_qty"`]);
  });

  it("names the indexes with the configured naming strategy", async () => {
    const snake = { namingStrategy: new SnakeNamingStrategy() };
    const items = (indexed: boolean) => () => {
      @Entity({ name: "mgei_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }

      if (!indexed) {
        @Entity({ name: "mgei_snake" })
        class Snake {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) itemCode!: string;
          @Column({ type: "int" }) qtyLeft!: number;
        }
        return [Owner, Snake];
      }

      @Entity({ name: "mgei_snake" })
      @UniqueIndex(["itemCode", "qtyLeft"])
      class Snake {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) itemCode!: string;
        @Column({ type: "int" }) qtyLeft!: number;
        @OneToOne(() => Owner) @RelationColumn() mainOwner!: Owner;
      }
      return [Owner, Snake];
    };
    await boot(items(false), "db", snake);

    const { up } = await generate(items(true), "db", snake);

    expect(up).toContain(
      `CREATE INDEX IF NOT EXISTS "INDEX_mgei_snake_item_code" ON "mgei_snake" ("item_code")`,
    );
    expect(up).toContain(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_mgei_snake_item_code_qty_left" ON "mgei_snake" ("item_code", "qty_left")`,
    );
    const migrated = await run(up, indexNames("mgei_snake"));
    expect((await generate(items(true), "db", snake)).filePath).toBe("");

    await boot(items(true), "synced", snake);
    expect(migrated).toEqual(await run([], indexNames("mgei_snake"), "synced"));
    expect(migrated).toHaveLength(3);
  });

  it("writes the index of a SINGLE_TABLE child on the root's table", async () => {
    const payments = (indexed: boolean) => () => {
      @Entity({ name: "mgei_payment" })
      @Inheritance({ strategy: "SINGLE_TABLE" })
      @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
      class Payment {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "int" }) amount!: number;
      }

      @Entity()
      class CardPayment extends Payment {
        @Column({ type: "varchar", length: 4, nullable: true }) last4!: string;
      }
      if (indexed) Index()(CardPayment.prototype, "last4");

      return [Payment, CardPayment];
    };
    await boot(payments(false));

    const { up } = await generate(payments(true));

    expect(up).toEqual([
      `CREATE INDEX IF NOT EXISTS "INDEX_mgei_payment_last4" ON "mgei_payment" ("last4")`,
    ]);
    expect(await run(up, indexNames("mgei_payment"))).toEqual(["INDEX_mgei_payment_last4"]);
  });

  describe("JOINED inheritance", () => {
    const vehicles = (doorsIndexed: boolean) => () => {
      @Entity({ name: "mgei_vehicle" })
      @Inheritance({ strategy: "JOINED" })
      @UniqueIndex(["vin"])
      class Vehicle {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) make!: string;
        @Column({ type: "varchar", length: 20 }) vin!: string;
      }

      @Entity({ name: "mgei_car" })
      class Car extends Vehicle {
        @Column({ type: "int" }) doors!: number;
      }
      if (doorsIndexed) Index()(Car.prototype, "doors");

      return [Vehicle, Car];
    };

    it("writes the child's own index on the child's table, and not its parent's", async () => {
      await boot(vehicles(false));

      const { up } = await generate(vehicles(true));

      expect(up).toEqual([
        `CREATE INDEX IF NOT EXISTS "INDEX_mgei_car_doors" ON "mgei_car" ("doors")`,
      ]);
    });

    it("finds nothing to write on a hierarchy synchronize created", async () => {
      await boot(vehicles(true));

      const { filePath } = await generate(vehicles(true));

      expect(filePath).toBe("");
    });
  });
});
