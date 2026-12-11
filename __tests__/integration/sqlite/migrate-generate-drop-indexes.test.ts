/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` drops the indexes an entity no longer declares and
 * re-creates the ones it redefines on a table that already exists.
 *
 * It used to add the missing indexes only. An index taken off an entity
 * stayed in the database, so a removed `@UniqueIndex` kept rejecting rows,
 * and an index redefined under the same name kept its old columns.
 *
 * Only an index whose name is the one the application's naming strategy
 * gives an index on its columns is dropped; one made by hand is left alone.
 * down() creates each dropped index again from the statement SQLite stored.
 * The MySQL / PostgreSQL test of the same name covers what SQLite lacks.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  DefaultNamingStrategy,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UniqueIndex,
} from "../../../src";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "../helpers/test-connection";

const HAND_MADE = "idx_mgdi_item_code_by_hand";

/** Item as first deployed, with five indexes. */
function v1(): any[] {
  @Entity({ name: "mgdi_item" })
  @Index(["code", "qty"])
  @UniqueIndex(["code"])
  @Index(["qty", "code"], "idx_mgdi_item_lookup")
  @UniqueIndex(["sku"], "uq_mgdi_item_sku_named")
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @Column({ type: "varchar", length: 20 }) sku!: string;
  }

  return [Item];
}

/**
 * Item later: three indexes taken off, `idx_mgdi_item_lookup` on its columns
 * the other way round, `uq_mgdi_item_sku_named` no longer unique.
 */
function v2(): any[] {
  @Entity({ name: "mgdi_item" })
  @Index(["code", "qty"], "idx_mgdi_item_lookup")
  @Index(["sku"], "uq_mgdi_item_sku_named")
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @Column({ type: "varchar", length: 20 }) sku!: string;
  }

  return [Item];
}

/** Names a single-column index `ix_<table>_<column>`. */
class ShortIndexNames extends DefaultNamingStrategy {
  indexName(tableName: string, columnName: string): string {
    return `ix_${tableName}_${columnName}`;
  }
}

describe("[Integration] SQLite: migrate:generate drops removed and redefined indexes", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgdi-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const options = () => ({
    type: "sqlite",
    database: path.join(dir, "db.sqlite"),
  });

  async function boot(entities: () => any[], extra: object = {}): Promise<void> {
    resetMetadata();
    const conn = await createTestConnection(
      { ...options(), ...extra, synchronize: true, logging: false } as any,
      () => ({ entities: entities() }),
    );
    await conn.cleanup();
  }

  async function generate(
    entities: () => any[],
    extra: object = {},
  ): Promise<{ up: string[]; down: string[]; filePath: string }> {
    resetMetadata();
    const cli = new MigrationCli([], {
      ...options(),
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

  /** Runs statements, then returns mgdi_item's indexes as SQLite stores them. */
  async function run(statements: string[]): Promise<string[]> {
    resetMetadata();
    const conn = await createTestConnection(
      { ...options(), synchronize: false, logging: false } as any,
      () => ({ entities: [] }),
    );
    try {
      for (const statement of statements) await conn.em.query(statement);
      const rows = (await conn.em.query(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mgdi_item' AND sql IS NOT NULL ORDER BY name`,
      )) as unknown as any[];
      return rows.map((row) => row.sql as string);
    } finally {
      await conn.cleanup();
    }
  }

  async function deploy(): Promise<string[]> {
    await boot(v1);
    return run([`CREATE INDEX "${HAND_MADE}" ON "mgdi_item" ("code")`]);
  }

  it("drops what the entity no longer declares and re-creates what it redefines", async () => {
    await deploy();

    const { up } = await generate(v2);

    expect([...up].sort()).toEqual(
      [
        `DROP INDEX IF EXISTS "INDEX_mgdi_item_code"`,
        `DROP INDEX IF EXISTS "idx_mgdi_item_code_qty"`,
        `DROP INDEX IF EXISTS "uq_mgdi_item_code"`,
        `DROP INDEX IF EXISTS "idx_mgdi_item_lookup"`,
        `DROP INDEX IF EXISTS "uq_mgdi_item_sku_named"`,
        `CREATE INDEX IF NOT EXISTS "idx_mgdi_item_lookup" ON "mgdi_item" ("code", "qty")`,
        `CREATE INDEX IF NOT EXISTS "uq_mgdi_item_sku_named" ON "mgdi_item" ("sku")`,
      ].sort(),
    );
    expect(up.indexOf(`DROP INDEX IF EXISTS "idx_mgdi_item_lookup"`)).toBeLessThan(
      up.findIndex((sql) => sql.startsWith(`CREATE INDEX IF NOT EXISTS "idx_mgdi_item_lookup"`)),
    );
    expect(await run(up)).toEqual([
      `CREATE INDEX "${HAND_MADE}" ON "mgdi_item" ("code")`,
      `CREATE INDEX "idx_mgdi_item_lookup" ON "mgdi_item" ("code", "qty")`,
      `CREATE INDEX "uq_mgdi_item_sku_named" ON "mgdi_item" ("sku")`,
    ]);
    expect((await generate(v2)).filePath).toBe("");
  });

  it("creates every index again as SQLite stored it in down()", async () => {
    const before = await deploy();

    const { up, down } = await generate(v2);
    await run(up);

    expect(await run(down)).toEqual(before);
    expect((await generate(v1)).filePath).toBe("");
  });

  it("recognises the names of the naming strategy the application runs with", async () => {
    const naming = { namingStrategy: new ShortIndexNames() };
    await boot(() => {
      @Entity({ name: "mgdi_item" })
      class Item {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) code!: string;
      }
      return [Item];
    }, naming);
    // The default strategy's name for the same index, made by hand here.
    await run([`CREATE INDEX "INDEX_mgdi_item_code" ON "mgdi_item" ("code")`]);

    const { up } = await generate(() => {
      @Entity({ name: "mgdi_item" })
      class Item {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) code!: string;
      }
      return [Item];
    }, naming);

    expect(up).toEqual([`DROP INDEX IF EXISTS "ix_mgdi_item_code"`]);
  });

  it("leaves an index alone while an entity still declares it as it is", async () => {
    await deploy();

    expect((await generate(v1)).filePath).toBe("");
  });
});
