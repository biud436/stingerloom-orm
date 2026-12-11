/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * With `detectIndexes`, `SchemaDiff.diff()` reports in `dropIndexes` the
 * indexes a migration drops from an existing table:
 * - `removed`: no entity declares it, and its name is the one the naming
 *   strategy gives an index on its columns. An index named any other way was
 *   made by hand and is left alone.
 * - `redefined`: an entity declares an index by that name on other key
 *   columns, or with other uniqueness. It is in `addIndexes` too.
 *
 * SchemaDiffMigrationGenerator drops them in up() before the indexes it adds,
 * and creates them again in down() from the definition the catalog gave.
 *
 * The query runner below answers each dialect's index query from rows given
 * per table, the way the catalog would.
 */
import "reflect-metadata";
import { createHash } from "crypto";
import {
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../src";
import {
  createSchemaDiffResult,
  IndexDropChange,
  SchemaDiff,
  SchemaDiffOptions,
} from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";
import { SchemaDialect } from "../../src/core/generators/SchemaGenerator";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";

/** An index as a test describes it; each dialect's rows are built from it. */
interface FakeIndex {
  name: string;
  columns: Array<string | null>;
  unique?: boolean;
  /** PostgreSQL / MySQL: a constraint owns it or depends on it. */
  constraint?: boolean;
  /** MySQL INDEX_TYPE. */
  type?: string;
  /** SQLite index_list origin. */
  origin?: string;
  definition?: string;
}

function runner(dialect: SchemaDialect, columns: string[], indexes: FakeIndex[]) {
  const query = jest.fn(async (input: any) => {
    const text: string = typeof input === "string" ? input : input.sql ?? input.text;
    if (dialect === "sqlite") {
      if (text.startsWith("PRAGMA table_xinfo")) {
        return columns.map((name, i) => ({
          name,
          type: i === 0 ? "INTEGER" : "TEXT",
          notnull: i === 0 ? 1 : 0,
          pk: i === 0 ? 1 : 0,
        }));
      }
      if (text.startsWith("PRAGMA index_list")) {
        return indexes.map((index) => ({
          name: index.name,
          unique: index.unique ? 1 : 0,
          origin: index.origin ?? "c",
        }));
      }
      const info = /PRAGMA index_info\("(.+)"\)/.exec(text);
      if (info) {
        const index = indexes.find((candidate) => candidate.name === info[1])!;
        return index.columns.map((name, seqno) => ({ seqno, name }));
      }
      if (text.includes("sqlite_master")) {
        return indexes.map((index) => ({
          name: index.name,
          definition: index.definition ?? `CREATE INDEX "${index.name}"`,
        }));
      }
      return [];
    }
    if (/information_schema\.columns/i.test(text)) {
      return columns.map((name) => ({
        column_name: name,
        data_type: "text",
        is_nullable: "YES",
      }));
    }
    if (dialect === "postgres" && text.includes("FROM pg_index ")) {
      return indexes.map((index) => ({
        name: index.name,
        is_unique: index.unique === true,
        is_constraint: index.constraint === true,
        is_expression: index.columns.includes(null),
        definition: index.definition ?? `CREATE INDEX ${index.name}`,
        columns: index.columns.filter((column) => column !== null),
      }));
    }
    if (dialect === "mysql" && text.includes("information_schema.STATISTICS")) {
      return indexes.flatMap((index) =>
        index.columns.map((column) => ({
          name: index.name,
          non_unique: index.unique ? 0 : 1,
          index_type: index.type ?? "BTREE",
          column_name: column,
          sub_part: null,
          sort_order: "A",
          foreign_keys: index.constraint ? 1 : 0,
        })),
      );
    }
    return [];
  });
  return { query };
}

@Entity({ name: "sddi_item" })
@Index(["code", "qty"], "idx_sddi_item_lookup")
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) code!: string;
  @Column({ type: "int" }) qty!: number;
}

const ITEM_COLUMNS = ["id", "code", "qty"];
const LOOKUP: FakeIndex = { name: "idx_sddi_item_lookup", columns: ["code", "qty"] };

async function diff(
  dialect: SchemaDialect,
  indexes: FakeIndex[],
  entity: any = Item,
  columns = ITEM_COLUMNS,
  options: SchemaDiffOptions = {},
) {
  return new SchemaDiff().diff(
    [entity],
    runner(dialect, columns, indexes),
    dialect,
    undefined,
    { detectIndexes: true, ...options },
  );
}

const dropped = (result: { dropIndexes?: IndexDropChange[] }) =>
  (result.dropIndexes ?? []).map((change) => `${change.indexName} ${change.reason}`);

describe("SchemaDiff: indexes a migration drops", () => {
  describe.each(["sqlite", "postgres", "mysql"] as SchemaDialect[])("%s", (dialect) => {
    it("drops each index named the way the naming strategy names one on its columns", async () => {
      const result = await diff(dialect, [
        LOOKUP,
        { name: "INDEX_sddi_item_code", columns: ["code"] },
        { name: "idx_sddi_item_qty", columns: ["qty"] },
        { name: "idx_sddi_item_qty_code", columns: ["qty", "code"] },
        { name: "uq_sddi_item_code_qty", columns: ["code", "qty"], unique: true },
      ]);

      expect(dropped(result)).toEqual([
        "INDEX_sddi_item_code removed",
        "idx_sddi_item_qty removed",
        "idx_sddi_item_qty_code removed",
        "uq_sddi_item_code_qty removed",
      ]);
      expect(result.addIndexes).toEqual([]);
    });

    it("leaves an index made by hand alone", async () => {
      const result = await diff(dialect, [
        LOOKUP,
        { name: "idx_sddi_item_code_by_hand", columns: ["code"] },
        // An ORM-style name, but not the one for its own columns.
        { name: "idx_sddi_item_code", columns: ["qty"] },
        { name: "INDEX_sddi_item_qty", columns: ["code"] },
      ]);

      expect(dropped(result)).toEqual([]);
    });

    it("re-creates a declared index whose columns changed", async () => {
      const result = await diff(dialect, [
        { name: "idx_sddi_item_lookup", columns: ["qty", "code"] },
      ]);

      expect(dropped(result)).toEqual(["idx_sddi_item_lookup redefined"]);
      expect(result.dropIndexes![0].columns).toEqual(["qty", "code"]);
      expect(result.addIndexes!.map((change) => change.indexName)).toEqual([
        "idx_sddi_item_lookup",
      ]);
    });

    it("re-creates a declared index whose uniqueness changed", async () => {
      const result = await diff(dialect, [{ ...LOOKUP, unique: true }]);

      expect(dropped(result)).toEqual(["idx_sddi_item_lookup redefined"]);
    });

    it("leaves a declared index alone when it matches", async () => {
      const result = await diff(dialect, [LOOKUP]);

      expect(result.dropIndexes).toEqual([]);
      expect(result.addIndexes).toEqual([]);
    });

    it("never drops an index on an expression", async () => {
      const result = await diff(dialect, [
        LOOKUP,
        { name: "idx_sddi_item_code", columns: [null] },
        { name: "idx_sddi_item_lookup_x", columns: ["code", null] },
      ]);

      expect(dropped(result)).toEqual([]);
    });

    it("carries the definition the catalog gave", async () => {
      const result = await diff(dialect, [
        LOOKUP,
        { name: "idx_sddi_item_qty", columns: ["qty"], definition: "CREATE INDEX q" },
      ]);

      if (dialect === "mysql") {
        expect(result.dropIndexes![0].definition).toBe(
          "CREATE INDEX `idx_sddi_item_qty` ON `sddi_item` (`qty`)",
        );
      } else {
        expect(result.dropIndexes![0].definition).toBe("CREATE INDEX q");
      }
    });

    it("names the strategy's indexes with the strategy given", async () => {
      class Short extends DefaultNamingStrategy {
        indexName(table: string, column: string): string {
          return `ix_${table}_${column}`;
        }
      }
      const result = await diff(
        dialect,
        [
          LOOKUP,
          { name: "ix_sddi_item_code", columns: ["code"] },
          { name: "INDEX_sddi_item_qty", columns: ["qty"] },
        ],
        Item,
        ITEM_COLUMNS,
        { namingStrategy: new Short() },
      );

      expect(dropped(result)).toEqual(["ix_sddi_item_code removed"]);
    });
  });

  it("never drops an index a PostgreSQL constraint owns or depends on", async () => {
    const result = await diff("postgres", [
      LOOKUP,
      { name: "uq_sddi_item_code", columns: ["code"], unique: true, constraint: true },
    ]);

    expect(dropped(result)).toEqual([]);
  });

  it("never drops the index of a MySQL foreign key", async () => {
    const result = await diff("mysql", [
      LOOKUP,
      { name: "idx_sddi_item_qty", columns: ["qty"], constraint: true },
    ]);

    expect(dropped(result)).toEqual([]);
  });

  it("never drops an index SQLite made for a UNIQUE or PRIMARY KEY clause", async () => {
    const result = await diff("sqlite", [
      LOOKUP,
      { name: "uq_sddi_item_code", columns: ["code"], unique: true, origin: "u" },
    ]);

    expect(dropped(result)).toEqual([]);
  });

  it("drops a MySQL FULLTEXT index and rebuilds it as one", async () => {
    const result = await diff("mysql", [
      LOOKUP,
      { name: "fts_sddi_item_code", columns: ["code"], type: "FULLTEXT" },
    ]);

    expect(result.dropIndexes).toEqual([
      expect.objectContaining({
        indexName: "fts_sddi_item_code",
        reason: "removed",
        definition: "CREATE FULLTEXT INDEX `fts_sddi_item_code` ON `sddi_item` (`code`)",
      }),
    ]);
  });

  it("re-creates a declared MySQL index that is FULLTEXT in the database", async () => {
    const result = await diff("mysql", [{ ...LOOKUP, type: "FULLTEXT" }]);

    expect(dropped(result)).toEqual(["idx_sddi_item_lookup redefined"]);
  });

  it("compares MySQL column names without regard to case", async () => {
    const result = await diff("mysql", [
      { name: "IDX_SDDI_ITEM_LOOKUP", columns: ["Code", "QTY"] },
    ]);

    expect(result.dropIndexes).toEqual([]);
    expect(result.addIndexes).toEqual([]);
  });

  it("compares PostgreSQL column names with case", async () => {
    const result = await diff("postgres", [
      { name: "idx_sddi_item_lookup", columns: ["Code", "qty"] },
    ]);

    expect(dropped(result)).toEqual(["idx_sddi_item_lookup redefined"]);
  });

  describe("long names", () => {
    const TABLE = "sddi_customer_subscription_billing_events";
    const COLUMN = "externalPaymentProviderReference";
    const FULL = `INDEX_${TABLE}_${COLUMN}`;

    @Entity({ name: TABLE })
    class Event {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "varchar", length: 40 }) externalPaymentProviderReference!: string;
    }

    it("recognises a name PostgreSQL cut to 63 bytes", async () => {
      const result = await diff(
        "postgres",
        [{ name: FULL.slice(0, 63), columns: [COLUMN] }],
        Event,
        ["id", COLUMN],
      );

      expect(dropped(result)).toEqual([`${FULL.slice(0, 63)} removed`]);
    });

    it("recognises a name shortened for MySQL", async () => {
      const hash = createHash("sha1").update(FULL).digest("hex").slice(0, 8);
      const fitted = `${FULL.slice(0, 55)}_${hash}`;
      const result = await diff("mysql", [{ name: fitted, columns: [COLUMN] }], Event, [
        "id",
        COLUMN,
      ]);

      expect(dropped(result)).toEqual([`${fitted} removed`]);
    });
  });
});

describe("SchemaDiffMigrationGenerator: indexes a migration drops", () => {
  @Entity({ name: "sddi_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "sddi_order" })
  @Index(["code"], "idx_sddi_order_lookup")
  class Order {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @ManyToOne(() => Owner, () => undefined)
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
  }

  const FK = new DefaultNamingStrategy().foreignKeyName("sddi_order", "owner_id", "sddi_owner");

  const removed: IndexDropChange = {
    tableName: "sddi_order",
    indexName: "idx_sddi_order_owner_id_code",
    reason: "removed",
    columns: ["owner_id", "code"],
    definition: "CREATE INDEX `idx_sddi_order_owner_id_code` ON `sddi_order` (`owner_id`, `code`)",
    entity: Order,
  };
  const redefined: IndexDropChange = {
    tableName: "sddi_order",
    indexName: "idx_sddi_order_lookup",
    reason: "redefined",
    columns: ["code", "owner_id"],
    definition: "CREATE INDEX `idx_sddi_order_lookup` ON `sddi_order` (`code`, `owner_id`)",
    entity: Order,
  };
  const rename = {
    tableName: "sddi_order",
    oldColumnName: "ref",
    newColumnName: "code",
    columnType: "VARCHAR(20)",
  };

  function orderDiff(extra: object = {}) {
    return createSchemaDiffResult({
      renamedColumns: [rename],
      dropIndexes: [removed, redefined],
      addIndexes: [{ tableName: "sddi_order", indexName: "idx_sddi_order_lookup", entity: Order }],
      ...extra,
    });
  }

  it("drops after the renames and before the indexes it adds, and restores last", () => {
    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(orderDiff(), "postgres");

    expect(up).toEqual([
      `ALTER TABLE "sddi_order" RENAME COLUMN "ref" TO "code"`,
      `DROP INDEX IF EXISTS "idx_sddi_order_owner_id_code"`,
      `DROP INDEX IF EXISTS "idx_sddi_order_lookup"`,
      `CREATE INDEX IF NOT EXISTS "idx_sddi_order_lookup" ON "public"."sddi_order" ("code")`,
    ]);
    expect(down).toEqual([
      `DROP INDEX IF EXISTS "public"."idx_sddi_order_lookup"`,
      `ALTER TABLE "sddi_order" RENAME COLUMN "code" TO "ref"`,
      removed.definition,
      redefined.definition,
    ]);
  });

  it("qualifies a pinned table's index with its schema on PostgreSQL", () => {
    const { up } = new SchemaDiffMigrationGenerator().dryRun(
      createSchemaDiffResult({ dropIndexes: [{ ...removed, schema: "app" }] }),
      "postgres",
    );

    expect(up).toEqual([`DROP INDEX IF EXISTS "app"."idx_sddi_order_owner_id_code"`]);
  });

  it("takes a MySQL foreign key off around an index that leads with its column", () => {
    const { up } = new SchemaDiffMigrationGenerator().dryRun(orderDiff(), "mysql");

    expect(up.slice(1, 5)).toEqual([
      `ALTER TABLE \`sddi_order\` DROP FOREIGN KEY \`${FK}\``,
      "DROP INDEX `idx_sddi_order_owner_id_code` ON `sddi_order`",
      expect.stringMatching(new RegExp(`^ALTER TABLE \`sddi_order\` ADD CONSTRAINT \`${FK}\``)),
      "DROP INDEX `idx_sddi_order_lookup` ON `sddi_order`",
    ]);
  });

  it("leaves a MySQL foreign key alone when the migration adds it", () => {
    const { up } = new SchemaDiffMigrationGenerator().dryRun(
      orderDiff({
        addForeignKeys: [{ tableName: "sddi_order", constraintName: FK, entity: Order }],
      }),
      "mysql",
    );

    expect(up[1]).toBe("DROP INDEX `idx_sddi_order_owner_id_code` ON `sddi_order`");
  });

  it("says in the migration file why each index goes", () => {
    const content = new SchemaDiffMigrationGenerator().generate(orderDiff(), "sqlite");

    expect(content).toContain(
      "// idx_sddi_order_owner_id_code: no entity declares this index any more",
    );
    expect(content).toContain(
      "// idx_sddi_order_lookup: Order declares it on other columns or with other uniqueness",
    );
    expect(content).toContain(`await query(\`DROP INDEX IF EXISTS "idx_sddi_order_lookup"\`);`);
  });
});
