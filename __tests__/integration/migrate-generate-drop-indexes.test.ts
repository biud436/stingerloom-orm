/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` drops the indexes an entity no longer declares and
 * re-creates the ones it redefines, against real servers (MySQL/MariaDB +
 * PostgreSQL).
 *
 * It used to compare an existing table's indexes by name and add the missing
 * ones only. An index taken off an entity stayed in the database, so a
 * removed `@UniqueIndex` kept rejecting rows, and an index redefined under
 * the same name kept its old columns.
 *
 * Only an index whose name is the one the naming strategy gives an index on
 * its columns is dropped; one made by hand is left alone. Every generated
 * statement is applied, up and down.
 *
 * Runs only under INTEGRATION_TEST=true; individual drivers can be disabled
 * with INTEGRATION_TEST_MYSQL=false / INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  Entity,
  FullTextIndex,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["mgdi_item", "mgdi_owner"];
const HAND_MADE = "idx_mgdi_item_code_by_hand";

/** Item as first deployed, with seven indexes. */
function v1(): any[] {
  @Entity({ name: "mgdi_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgdi_item" })
  @Index(["code", "qty"])
  @UniqueIndex(["code"])
  @Index(["owner_id", "qty"])
  @Index(["qty", "code"], "idx_mgdi_item_lookup")
  @UniqueIndex(["sku"], "uq_mgdi_item_sku_named")
  @Index(["qty"], { include: ["code"] })
  @FullTextIndex(["code"])
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @Column({ type: "varchar", length: 20 }) sku!: string;
    @ManyToOne(() => Owner, () => undefined)
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
  }

  return [Owner, Item];
}

/**
 * Item later: five indexes taken off, `idx_mgdi_item_lookup` on its columns
 * the other way round, `uq_mgdi_item_sku_named` no longer unique.
 */
function v2(): any[] {
  @Entity({ name: "mgdi_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgdi_item" })
  @Index(["code", "qty"], "idx_mgdi_item_lookup")
  @Index(["sku"], "uq_mgdi_item_sku_named")
  @Index(["qty"], { include: ["code"] })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @Column({ type: "varchar", length: 20 }) sku!: string;
    @ManyToOne(() => Owner, () => undefined)
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
  }

  return [Owner, Item];
}

describe.each(drivers)(
  "[Integration][$label] migrate:generate drops removed and redefined indexes",
  ({ type, options }: TestDriverConfig) => {
    let dir: string;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    async function connect() {
      resetMetadata();
      return createTestConnection(
        { ...options, synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
    }

    async function run(statements: string[]): Promise<void> {
      const conn = await connect();
      try {
        for (const statement of statements) await conn.em.query(statement);
      } finally {
        await conn.cleanup();
      }
    }

    async function dropAll(): Promise<void> {
      await run(
        TABLES.map((table) =>
          type === "postgres"
            ? `DROP TABLE IF EXISTS ${q(table)} CASCADE`
            : `DROP TABLE IF EXISTS ${q(table)}`,
        ),
      );
    }

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgdi-"));
      await dropAll();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await dropAll();
      resetMetadata();
    }, 30000);

    async function synchronize(entities: () => any[]): Promise<void> {
      resetMetadata();
      const booted = await createTestConnection(
        { ...options, synchronize: { mode: true, continueOnError: false }, logging: false },
        () => ({ entities: entities() }),
      );
      await booted.cleanup();
    }

    async function generate(
      entities: () => any[],
    ): Promise<{ up: string[]; down: string[]; filePath: string }> {
      resetMetadata();
      const cli = new MigrationCli([], {
        ...options,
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

    /**
     * The indexes on mgdi_item as `name unique? (key columns)`, without the
     * primary key's. MySQL also keeps an index of its own for a foreign key
     * no other index covers, named after the constraint (`fk_…`); it comes
     * and goes with the constraint, so it is left out.
     */
    async function indexes(): Promise<string[]> {
      const conn = await connect();
      try {
        const found = (await conn.em.query(
          type === "postgres"
            ? `SELECT i.relname AS name, x.indisunique AS u,
                      (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                         FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                        WHERE k.ord <= x.indnkeyatts) AS cols
                 FROM pg_index x
                 JOIN pg_class i ON i.oid = x.indexrelid
                 JOIN pg_class t ON t.oid = x.indrelid
                WHERE t.relname = 'mgdi_item' AND t.relnamespace = current_schema()::regnamespace
                  AND NOT x.indisprimary`
            : `SELECT INDEX_NAME AS name, MIN(NON_UNIQUE) = 0 AS u,
                      GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
                 FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mgdi_item'
                  AND INDEX_NAME <> 'PRIMARY'
                GROUP BY INDEX_NAME`,
        )) as unknown as any[];
        return found
          .filter((r) => !String(r.name).startsWith("fk_"))
          .map((r) => `${r.name}${r.u === true || Number(r.u) === 1 ? " unique" : ""} (${r.cols ?? "expression"})`)
          .sort();
      } finally {
        await conn.cleanup();
      }
    }

    async function foreignKeyCount(): Promise<number> {
      const conn = await connect();
      try {
        const found = (await conn.em.query(
          type === "postgres"
            ? `SELECT COUNT(*) AS n FROM information_schema.table_constraints WHERE constraint_type = 'FOREIGN KEY' AND table_schema = current_schema() AND table_name = 'mgdi_item'`
            : `SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_TYPE = 'FOREIGN KEY' AND TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mgdi_item'`,
        )) as unknown as any[];
        return Number(found[0].n);
      } finally {
        await conn.cleanup();
      }
    }

    async function deploy(): Promise<string[]> {
      await synchronize(v1);
      await run([`CREATE INDEX ${q(HAND_MADE)} ON ${q("mgdi_item")} (${q("code")})`]);
      return indexes();
    }

    // PostgreSQL's full-text index is on an expression, which is not compared.
    const fullText =
      type === "mysql" ? [] : ["fts_mgdi_item_code (expression)"];

    it("starts from every index v1 declares and one made by hand", async () => {
      expect(await deploy()).toEqual(
        [
          "INDEX_mgdi_item_code (code)",
          "idx_mgdi_item_code_by_hand (code)",
          "idx_mgdi_item_code_qty (code,qty)",
          "idx_mgdi_item_lookup (qty,code)",
          "idx_mgdi_item_owner_id_qty (owner_id,qty)",
          "idx_mgdi_item_qty (qty)",
          "uq_mgdi_item_code unique (code)",
          "uq_mgdi_item_sku_named unique (sku)",
          type === "mysql" ? "fts_mgdi_item_code (code)" : "fts_mgdi_item_code (expression)",
        ].sort(),
      );
    }, 60000);

    it("drops what v2 no longer declares and re-creates what it redefines", async () => {
      await deploy();

      const migration = await generate(v2);
      await run(migration.up);

      expect(await indexes()).toEqual(
        [
          HAND_MADE + " (code)",
          "idx_mgdi_item_lookup (code,qty)",
          "idx_mgdi_item_qty (qty)",
          "uq_mgdi_item_sku_named (sku)",
          ...fullText,
        ].sort(),
      );
      expect(await foreignKeyCount()).toBe(1);
      expect((await generate(v2)).filePath).toBe("");
    }, 60000);

    it("says in the migration why each index goes", async () => {
      await deploy();

      const { filePath } = await generate(v2);
      const content = fs.readFileSync(filePath, "utf8");

      expect(content).toContain(
        "// idx_mgdi_item_owner_id_qty: no entity declares this index any more",
      );
      expect(content).toContain(
        "// idx_mgdi_item_lookup: Item declares it on other columns or with other uniqueness",
      );
      expect(content).not.toContain(HAND_MADE);
    }, 60000);

    it("puts every index back as it was in down()", async () => {
      const before = await deploy();

      const migration = await generate(v2);
      await run(migration.up);
      await run(migration.down);

      expect(await indexes()).toEqual(before);
      expect(await foreignKeyCount()).toBe(1);
      expect((await generate(v1)).filePath).toBe("");
    }, 60000);

    if (type === "mysql") {
      it("takes the foreign key off around an index it depends on", async () => {
        await deploy();

        const { up } = await generate(v2);
        const drop = up.findIndex((sql) =>
          sql.startsWith("DROP INDEX `idx_mgdi_item_owner_id_qty`"),
        );

        expect(up[drop - 1]).toMatch(/^ALTER TABLE `mgdi_item` DROP FOREIGN KEY `fk_/);
        expect(up[drop + 1]).toMatch(/^ALTER TABLE `mgdi_item` ADD CONSTRAINT `fk_/);
      }, 60000);
    }
  },
);
