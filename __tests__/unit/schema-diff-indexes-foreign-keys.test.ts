/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `SchemaDiff.diff()` with `detectIndexes` / `detectForeignKeys` reports the
 * indexes and foreign key constraints an existing table lacks, matched by
 * name against the database's catalog. `migrate:generate` turns both on, so
 * a migration creates what `synchronize` would create on the same table.
 *
 * The query runner below answers from an in-memory catalog the way each
 * dialect's catalog queries do, and records every query.
 */
import "reflect-metadata";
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
  UniqueIndex,
} from "../../src";
import { SchemaDiff, SchemaDiffOptions } from "../../src/core/generators/SchemaDiff";
import { SchemaDialect } from "../../src/core/generators/SchemaGenerator";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";

interface CatalogTable {
  columns: string[];
  indexes?: string[];
  foreignKeys?: string[];
}

type Catalog = Record<string, CatalogTable>;

interface RecordedQuery {
  text: string;
  values: unknown[];
}

/** The MySQL / PostgreSQL index query, which names the constraint tables too. */
const INDEX_QUERY = /information_schema\.STATISTICS|FROM pg_index /;

/**
 * Answers the diff's catalog queries from `catalog`, keyed by
 * `table` (or `schema.table` on PostgreSQL).
 */
function catalogRunner(dialect: SchemaDialect, catalog: Catalog) {
  const queries: RecordedQuery[] = [];
  const lookup = (schema: string | undefined, table: string) =>
    catalog[schema && schema !== "public" ? `${schema}.${table}` : table];

  const query = jest.fn(async (input: any) => {
    const text: string = typeof input === "string" ? input : input.sql ?? input.text;
    const values: unknown[] = typeof input === "string" ? [] : input.values ?? [];
    queries.push({ text, values });

    if (dialect === "sqlite") {
      const pragma = /PRAGMA (table_xinfo|index_list)\("(.+)"\)/.exec(text);
      if (!pragma) return [];
      const table = lookup(undefined, pragma[2]);
      if (!table) return [];
      if (pragma[1] === "table_xinfo") {
        return table.columns.map((name, i) => ({
          name,
          type: i === 0 ? "INTEGER" : "TEXT",
          notnull: i === 0 ? 1 : 0,
          pk: i === 0 ? 1 : 0,
        }));
      }
      return (table.indexes ?? []).map((name) => ({ name }));
    }

    const [schema, tableName] =
      dialect === "postgres"
        ? [values[0] as string, values[1] as string]
        : [undefined, values[0] as string];
    const table = lookup(schema, tableName);
    if (!table) return [];
    if (/information_schema\.columns/i.test(text)) {
      return table.columns.map((name) => ({
        column_name: name,
        data_type: "text",
        is_nullable: "YES",
      }));
    }
    if (INDEX_QUERY.test(text)) {
      return (table.indexes ?? []).map((name) => ({ name }));
    }
    if (/TABLE_CONSTRAINTS|REFERENTIAL_CONSTRAINTS|pg_constraint/.test(text)) {
      return (table.foreignKeys ?? []).map((name) => ({ name }));
    }
    return [];
  });
  return { query, queries };
}

const indexQueries = (queries: RecordedQuery[]) =>
  queries.filter((q) => /index_list/.test(q.text) || INDEX_QUERY.test(q.text));
// Not the types of joined columns, which MySQL needs to change any of them:
// the catalog above says `text` for every column, so some change here. Nor
// the columns, which are read together with whether the primary key has them.
const foreignKeyQueries = (queries: RecordedQuery[]) =>
  queries.filter(
    (q) =>
      /TABLE_CONSTRAINTS|REFERENTIAL_CONSTRAINTS|pg_constraint|foreign_key_list/.test(q.text) &&
      !INDEX_QUERY.test(q.text) &&
      !/AS referenced_type|as (in|has)_primary_key/i.test(q.text),
  );

@Entity({ name: "sdif_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "sdif_item" })
@UniqueIndex(["code"])
@Index(["code", "qty"])
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  @Column({ type: "int" }) qty!: number;
  @ManyToOne(() => Owner, () => undefined)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
  @OneToOne(() => Owner)
  @RelationColumn({ name: "main_owner_id" })
  mainOwner!: Owner;
}

const ITEM_COLUMNS = ["id", "code", "qty", "owner_id", "main_owner_id"];
const ITEM_INDEXES = [
  "INDEX_sdif_item_code",
  "idx_sdif_item_code_qty",
  "uq_sdif_item_code",
  "uq_sdif_item_main_owner_id",
];
const naming = new DefaultNamingStrategy();
const ITEM_FOREIGN_KEYS = [
  naming.foreignKeyName("sdif_item", "owner_id", "sdif_owner"),
  naming.foreignKeyName("sdif_item", "main_owner_id", "sdif_owner"),
];

const BOTH: SchemaDiffOptions = { detectIndexes: true, detectForeignKeys: true };

async function diff(
  dialect: SchemaDialect,
  entities: any[],
  catalog: Catalog,
  options: SchemaDiffOptions = BOTH,
) {
  const runner = catalogRunner(dialect, catalog);
  const result = await new SchemaDiff().diff(entities, runner, dialect, undefined, options);
  return { result, queries: runner.queries };
}

describe("SchemaDiff: indexes and foreign keys of existing tables", () => {
  describe.each(["sqlite", "postgres", "mysql"] as SchemaDialect[])("%s", (dialect) => {
    it("reports every declared index the table lacks, with the entity that declares it", async () => {
      const { result } = await diff(dialect, [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS },
      });

      expect(result.addIndexes).toEqual(
        ITEM_INDEXES.map((indexName) => ({
          tableName: "sdif_item",
          indexName,
          entity: Item,
        })),
      );
    });

    it("reports nothing for an index the table has", async () => {
      const { result } = await diff(dialect, [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: {
          columns: ITEM_COLUMNS,
          indexes: [...ITEM_INDEXES, "some_other_index"],
          foreignKeys: ITEM_FOREIGN_KEYS,
        },
      });

      expect(result.addIndexes).toEqual([]);
      expect(result.addForeignKeys ?? []).toEqual([]);
    });

    it("reports only the missing one when the table has some", async () => {
      const { result } = await diff(dialect, [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: {
          columns: ITEM_COLUMNS,
          indexes: ITEM_INDEXES.filter((name) => name !== "uq_sdif_item_code"),
          foreignKeys: ITEM_FOREIGN_KEYS.slice(1),
        },
      });

      expect(result.addIndexes!.map((change) => change.indexName)).toEqual([
        "uq_sdif_item_code",
      ]);
      if (dialect !== "sqlite") {
        expect(result.addForeignKeys).toEqual([
          {
            tableName: "sdif_item",
            constraintName: ITEM_FOREIGN_KEYS[0],
            entity: Item,
          },
        ]);
      }
    });

    it("leaves a new table's indexes and constraints to CREATE TABLE", async () => {
      const { result, queries } = await diff(dialect, [Owner, Item], {
        sdif_owner: { columns: ["id"] },
      });

      expect(result.addTables).toEqual(["sdif_item"]);
      expect(result.addIndexes).toEqual([]);
      expect(result.addForeignKeys ?? []).toEqual([]);
      expect(
        indexQueries(queries).some((q) =>
          [q.text, ...q.values].some((part) => String(part).includes("sdif_item")),
        ),
      ).toBe(false);
    });

    it("reads no index or constraint catalog when the options are off", async () => {
      const { result, queries } = await diff(
        dialect,
        [Owner, Item],
        { sdif_owner: { columns: ["id"] }, sdif_item: { columns: ITEM_COLUMNS } },
        {},
      );

      expect(result.addIndexes).toBeUndefined();
      expect(result.addForeignKeys).toBeUndefined();
      expect(indexQueries(queries)).toEqual([]);
      expect(foreignKeyQueries(queries)).toEqual([]);
    });

    it("reads only the catalog it is asked for", async () => {
      const catalog: Catalog = {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS },
      };

      const onlyIndexes = await diff(dialect, [Owner, Item], catalog, { detectIndexes: true });
      expect(onlyIndexes.result.addIndexes).toHaveLength(ITEM_INDEXES.length);
      expect(onlyIndexes.result.addForeignKeys).toBeUndefined();
      expect(foreignKeyQueries(onlyIndexes.queries)).toEqual([]);

      const onlyForeignKeys = await diff(dialect, [Owner, Item], catalog, {
        detectForeignKeys: true,
      });
      expect(onlyForeignKeys.result.addIndexes).toBeUndefined();
      expect(indexQueries(onlyForeignKeys.queries)).toEqual([]);
    });
  });

  describe("foreign keys", () => {
    it.each(["postgres", "mysql"] as SchemaDialect[])(
      "reports the constraints an existing %s table lacks",
      async (dialect) => {
        const { result } = await diff(dialect, [Owner, Item], {
          sdif_owner: { columns: ["id"] },
          sdif_item: { columns: ITEM_COLUMNS, indexes: ITEM_INDEXES },
        });

        expect(result.addForeignKeys).toEqual(
          ITEM_FOREIGN_KEYS.map((constraintName) => ({
            tableName: "sdif_item",
            constraintName,
            entity: Item,
          })),
        );
      },
    );

    it("never reports one on SQLite, which cannot add a constraint to an existing table", async () => {
      const { result, queries } = await diff("sqlite", [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS, indexes: ITEM_INDEXES },
      });

      expect(result.addForeignKeys).toBeUndefined();
      expect(foreignKeyQueries(queries)).toEqual([]);
      expect(result.addIndexes).toEqual([]);
    });

    it("reports the key of a JOINED child to its root", async () => {
      @Entity({ name: "sdif_vehicle" })
      @Inheritance({ strategy: "JOINED" })
      class Vehicle {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "sdif_car" })
      class Car extends Vehicle {
        @Column({ type: "int" }) doors!: number;
      }

      const { result } = await diff("postgres", [Vehicle, Car], {
        sdif_vehicle: { columns: ["id"] },
        sdif_car: { columns: ["id", "doors"] },
      });

      expect(result.addForeignKeys).toEqual([
        {
          tableName: "sdif_car",
          constraintName: naming.foreignKeyName("sdif_car", "id", "sdif_vehicle"),
          entity: Car,
        },
      ]);
    });

    it("skips a relation declared with createForeignKeyConstraints: false", async () => {
      @Entity({ name: "sdif_loose" })
      class Loose {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Owner, () => undefined, { createForeignKeyConstraints: false })
        @RelationColumn({ name: "owner_id" })
        owner!: Owner;
      }

      const { result } = await diff("mysql", [Owner, Loose], {
        sdif_owner: { columns: ["id"] },
        sdif_loose: { columns: ["id", "owner_id"] },
      });

      expect(result.addForeignKeys).toEqual([]);
    });
  });

  describe("catalog queries", () => {
    it("asks SQLite with PRAGMA index_list on the quoted table name", async () => {
      const { queries } = await diff("sqlite", [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS },
      });

      expect(indexQueries(queries).map((q) => q.text)).toEqual([
        'PRAGMA index_list("sdif_owner")',
        'PRAGMA index_list("sdif_item")',
      ]);
    });

    it("asks MySQL for the current database's indexes and constraints with bound names", async () => {
      const { queries } = await diff("mysql", [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS },
      });

      const [, itemIndexes] = indexQueries(queries);
      expect(itemIndexes.text).toContain("information_schema.STATISTICS");
      expect(itemIndexes.text).toContain("TABLE_SCHEMA = DATABASE()");
      expect(itemIndexes.values).toEqual(["sdif_item"]);
      const [, itemForeignKeys] = foreignKeyQueries(queries);
      expect(itemForeignKeys.text).toContain("information_schema.REFERENTIAL_CONSTRAINTS");
      expect(itemForeignKeys.text).toContain("CONSTRAINT_SCHEMA = DATABASE()");
      expect(itemForeignKeys.values).toEqual(["sdif_item"]);
    });

    it("asks PostgreSQL in the default schema with bound names", async () => {
      const { queries } = await diff("postgres", [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: { columns: ITEM_COLUMNS },
      });

      const [, itemIndexes] = indexQueries(queries);
      expect(itemIndexes.text).toContain("FROM pg_index ");
      expect(itemIndexes.values).toEqual(["public", "sdif_item"]);
      const [, itemForeignKeys] = foreignKeyQueries(queries);
      expect(itemForeignKeys.text).toContain("con.contype = 'f'");
      expect(itemForeignKeys.values).toEqual(["public", "sdif_item"]);
    });

    it("asks PostgreSQL in a pinned table's schema and carries the schema", async () => {
      @Entity({ name: "sdif_pinned", schema: "sdif_app" })
      class Pinned {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) code!: string;
        @ManyToOne(() => Owner, () => undefined)
        @RelationColumn({ name: "owner_id" })
        owner!: Owner;
      }

      const { result, queries } = await diff("postgres", [Owner, Pinned], {
        sdif_owner: { columns: ["id"] },
        "sdif_app.sdif_pinned": { columns: ["id", "code", "owner_id"] },
      });

      expect(indexQueries(queries)[1].values).toEqual(["sdif_app", "sdif_pinned"]);
      expect(foreignKeyQueries(queries)[1].values).toEqual(["sdif_app", "sdif_pinned"]);
      expect(result.addIndexes).toEqual([
        {
          tableName: "sdif_pinned",
          schema: "sdif_app",
          indexName: "INDEX_sdif_pinned_code",
          entity: Pinned,
        },
      ]);
      expect(result.addForeignKeys).toEqual([
        expect.objectContaining({ tableName: "sdif_pinned", schema: "sdif_app" }),
      ]);
    });
  });

  describe("name matching", () => {
    it.each(["mysql", "sqlite"] as SchemaDialect[])(
      "matches names without regard to case on %s",
      async (dialect) => {
        const { result } = await diff(dialect, [Owner, Item], {
          sdif_owner: { columns: ["id"] },
          sdif_item: {
            columns: ITEM_COLUMNS,
            indexes: ITEM_INDEXES.map((name) => name.toUpperCase()),
            foreignKeys: ITEM_FOREIGN_KEYS.map((name) => name.toUpperCase()),
          },
        });

        expect(result.addIndexes).toEqual([]);
        expect(result.addForeignKeys ?? []).toEqual([]);
      },
    );

    it("matches names with case on PostgreSQL, which keeps a quoted name's case", async () => {
      const { result } = await diff("postgres", [Owner, Item], {
        sdif_owner: { columns: ["id"] },
        sdif_item: {
          columns: ITEM_COLUMNS,
          indexes: ITEM_INDEXES.map((name) => name.toLowerCase()),
          foreignKeys: ITEM_FOREIGN_KEYS,
        },
      });

      expect(result.addIndexes!.map((change) => change.indexName)).toEqual([
        "INDEX_sdif_item_code",
      ]);
    });

    it("matches a name PostgreSQL cut to 63 bytes", async () => {
      const table = "sdif_a_table_name_long_enough_to_push_the_index_name";
      @Entity({ name: table })
      class Long {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) description_text!: string;
      }
      const full = `INDEX_${table}_description_text`;
      expect(Buffer.byteLength(full)).toBeGreaterThan(63);

      const stored = await diff("postgres", [Long], {
        [table]: { columns: ["id", "description_text"], indexes: [full.slice(0, 63)] },
      });
      expect(stored.result.addIndexes).toEqual([]);

      const missing = await diff("postgres", [Long], {
        [table]: { columns: ["id", "description_text"] },
      });
      expect(missing.result.addIndexes!.map((change) => change.indexName)).toEqual([full]);
    });

    it("cuts a multibyte name on a character boundary, as PostgreSQL does", async () => {
      const column = `ab${"설명_".repeat(10)}`; // 7 bytes per repeat
      @Entity({ name: "sdif_mb" })
      class Multibyte {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20, name: column }) text!: string;
      }
      const full = `INDEX_sdif_mb_${column}`;
      // 16 ASCII bytes, then 3-byte characters and "_": byte 63 falls inside one.
      let cut = "";
      for (const char of full) {
        if (Buffer.byteLength(cut + char) > 63) break;
        cut += char;
      }
      expect(Buffer.byteLength(cut)).toBeLessThan(63);

      const { result } = await diff("postgres", [Multibyte], {
        sdif_mb: { columns: ["id", column], indexes: [cut] },
      });

      expect(result.addIndexes).toEqual([]);
    });
  });

  describe("naming strategy", () => {
    it("names the indexes and constraints with the strategy in the options", async () => {
      const strategy = new DefaultNamingStrategy();
      strategy.indexName = (table, column) => `ix__${table}__${column}`;
      strategy.foreignKeyName = (table, column) => `fk__${table}__${column}`;

      const { result } = await diff(
        "postgres",
        [Owner, Item],
        {
          sdif_owner: { columns: ["id"] },
          sdif_item: { columns: ITEM_COLUMNS },
        },
        { ...BOTH, namingStrategy: strategy },
      );

      expect(result.addIndexes!.map((change) => change.indexName)).toContain(
        "ix__sdif_item__code",
      );
      expect(result.addForeignKeys!.map((change) => change.constraintName)).toEqual([
        "fk__sdif_item__owner_id",
        "fk__sdif_item__main_owner_id",
      ]);
    });
  });

  describe("inheritance", () => {
    @Entity({ name: "sdif_payment" })
    @Inheritance({ strategy: "SINGLE_TABLE" })
    @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
    class Payment {
      @PrimaryGeneratedColumn() id!: number;
      @Index() @Column({ type: "int" }) amount!: number;
    }

    @Entity()
    class CardPayment extends Payment {
      @Index() @Column({ type: "varchar", length: 4, nullable: true }) last4!: string;
    }

    @Entity()
    class CashPayment extends Payment {
      @Column({ type: "varchar", length: 20, nullable: true }) till!: string;
    }

    const paymentTable = {
      sdif_payment: { columns: ["id", "amount", "kind", "last4", "till"] },
    };

    it("reports a SINGLE_TABLE child's index on its root's table, once per name", async () => {
      const { result } = await diff("sqlite", [Payment, CardPayment, CashPayment], paymentTable);

      expect(result.addIndexes).toEqual([
        { tableName: "sdif_payment", indexName: "INDEX_sdif_payment_amount", entity: Payment },
        { tableName: "sdif_payment", indexName: "INDEX_sdif_payment_last4", entity: CardPayment },
      ]);
    });

    it("finds the children's indexes when only the root is listed", async () => {
      const { result } = await diff("sqlite", [Payment], paymentTable);

      expect(result.addIndexes!.map((change) => change.indexName)).toEqual([
        "INDEX_sdif_payment_amount",
        "INDEX_sdif_payment_last4",
      ]);
    });

    it("does not report a JOINED parent's index on the child's table", async () => {
      @Entity({ name: "sdif_animal" })
      @Inheritance({ strategy: "JOINED" })
      class Animal {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) name!: string;
      }
      @Entity({ name: "sdif_dog" })
      class Dog extends Animal {
        @Index() @Column({ type: "varchar", length: 20 }) breed!: string;
      }

      const { result } = await diff("sqlite", [Animal, Dog], {
        sdif_animal: { columns: ["id", "name"], indexes: ["INDEX_sdif_animal_name"] },
        sdif_dog: { columns: ["id", "breed"] },
      });

      expect(result.addIndexes).toEqual([
        { tableName: "sdif_dog", indexName: "INDEX_sdif_dog_breed", entity: Dog },
      ]);
    });
  });
});
