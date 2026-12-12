/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * With `detectDefaults`, `SchemaDiff.diff()` reports in `alterDefaults` the
 * columns whose declared `@Column({ default })` differs from the default the
 * database has, and SchemaDiffMigrationGenerator writes `SET DEFAULT` /
 * `DROP DEFAULT` for them, restoring the previous default in down().
 *
 * A column that declares no default is not compared, so a default the
 * database has without the entity declaring it stays. On MySQL a column that
 * also changes type is restated whole by MODIFY COLUMN, which carries the
 * default both ways.
 *
 * The query runner below answers the column query with rows given per test,
 * the way each catalog reports them.
 */
import "reflect-metadata";
import { Column, Entity, PrimaryGeneratedColumn } from "../../src";
import {
  createSchemaDiffResult,
  SchemaDiff,
} from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";
import { SchemaDialect } from "../../src/core/generators/SchemaGenerator";

@Entity({ name: "scd_item" })
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20, default: "active" }) status!: string;
  @Column({ type: "int", default: 0 }) qty!: number;
  @Column({ type: "boolean", default: true }) visible!: boolean;
  @Column({ type: "varchar", length: 20, nullable: true }) legacy!: string | null;
  @Column({ type: "varchar", length: 20, nullable: true, default: null })
  label!: string | null;
  @Column({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) createdAt!: Date;
}

type Defaults = Partial<Record<"id" | "status" | "qty" | "visible" | "legacy" | "label" | "createdAt", string | null>>;

/** PostgreSQL's columns for Item, with the given defaults. */
function pgColumns(defaults: Defaults): Array<Record<string, unknown>> {
  return [
    { column_name: "id", data_type: "integer", is_nullable: "NO", numeric_precision: 32, column_default: "nextval('scd_item_id_seq'::regclass)" },
    { column_name: "status", data_type: "character varying", is_nullable: "NO", character_maximum_length: 20, column_default: defaults.status ?? null },
    { column_name: "qty", data_type: "integer", is_nullable: "NO", numeric_precision: 32, column_default: defaults.qty ?? null },
    { column_name: "visible", data_type: "boolean", is_nullable: "NO", column_default: defaults.visible ?? null },
    { column_name: "legacy", data_type: "character varying", is_nullable: "YES", character_maximum_length: 20, column_default: defaults.legacy ?? null },
    { column_name: "label", data_type: "character varying", is_nullable: "YES", character_maximum_length: 20, column_default: defaults.label ?? null },
    { column_name: "createdAt", data_type: "timestamp without time zone", is_nullable: "NO", column_default: defaults.createdAt ?? null },
  ];
}

/** MySQL's / MariaDB's columns for Item; `legacyType` changes legacy's width. */
function mySqlColumns(
  defaults: Defaults,
  extra: Defaults = {},
  legacyType = "varchar(20)",
): Array<Record<string, unknown>> {
  const row = (name: keyof Defaults, dataType: string, columnType: string, nullable: boolean, more: object = {}) => ({
    column_name: name,
    data_type: dataType,
    column_type: columnType,
    is_nullable: nullable ? "YES" : "NO",
    column_default: defaults[name] ?? null,
    extra: extra[name] ?? "",
    ...more,
  });
  return [
    row("id", "int", "int(11)", false, { numeric_precision: 10, extra: "auto_increment" }),
    row("status", "varchar", "varchar(20)", false, { character_maximum_length: 20 }),
    row("qty", "int", "int(11)", false, { numeric_precision: 10 }),
    row("visible", "tinyint", "tinyint(1)", false, { numeric_precision: 3 }),
    row("legacy", "varchar", legacyType, true, { character_maximum_length: Number(/\d+/.exec(legacyType)![0]) }),
    row("label", "varchar", "varchar(20)", true, { character_maximum_length: 20 }),
    row("createdAt", "datetime", "datetime", false),
  ];
}

function runner(rows: object[], version = "8.4.3") {
  const query = jest.fn(async (input: any) => {
    const text: string = typeof input === "string" ? input : (input.sql ?? input.text);
    if (/information_schema\.columns/i.test(text)) return rows;
    if (text.startsWith("SELECT VERSION()")) return [{ version }];
    return [];
  });
  return { query };
}

async function diffOf(dialect: SchemaDialect, rows: object[], version?: string, detectDefaults = true) {
  const queryRunner = runner(rows, version);
  const diff = await new SchemaDiff().diff([Item], queryRunner, dialect, undefined, {
    detectDefaults,
  });
  return { diff, queryRunner };
}

const PG_MATCHING: Defaults = {
  status: "'active'::character varying",
  qty: "0",
  visible: "true",
  legacy: "'by hand'::character varying",
  label: "NULL::character varying",
  createdAt: "CURRENT_TIMESTAMP",
};

describe("SchemaDiff detectDefaults", () => {
  describe("PostgreSQL", () => {
    it("reports nothing when every declared default is the one the catalog has", async () => {
      const { diff } = await diffOf("postgres", pgColumns(PG_MATCHING));

      expect(diff.alterColumns).toEqual([]);
      expect(diff.alterDefaults).toEqual([]);
    });

    it("reports each declared default the catalog lacks or spells otherwise, with the default to restore", async () => {
      const { diff } = await diffOf(
        "postgres",
        pgColumns({
          ...PG_MATCHING,
          status: "'draft'::character varying",
          qty: "5",
          label: "'x'::character varying",
          createdAt: null,
        }),
      );

      expect(diff.alterDefaults).toEqual([
        { tableName: "scd_item", columnName: "status", defaultValue: "active", currentDefault: "'draft'::character varying" },
        { tableName: "scd_item", columnName: "qty", defaultValue: 0, currentDefault: "5" },
        { tableName: "scd_item", columnName: "label", defaultValue: null, currentDefault: "'x'::character varying" },
        { tableName: "scd_item", columnName: "createdAt", defaultValue: "(CURRENT_TIMESTAMP)" },
      ]);
    });

    it("leaves a default the entity does not declare", async () => {
      const { diff } = await diffOf("postgres", pgColumns({ ...PG_MATCHING, legacy: "'other'::character varying" }));

      expect(diff.alterDefaults).toEqual([]);
    });

    it("compares nothing and reads no default without detectDefaults", async () => {
      const { diff, queryRunner } = await diffOf(
        "postgres",
        pgColumns({ ...PG_MATCHING, status: "'draft'::character varying" }),
        undefined,
        false,
      );

      expect(diff.alterDefaults).toBeUndefined();
      expect(queryRunner.query).not.toHaveBeenCalledWith("SELECT VERSION() AS version");
    });

    it("writes SET DEFAULT and DROP DEFAULT in up(), and the catalog's previous defaults in down()", async () => {
      const { diff } = await diffOf(
        "postgres",
        pgColumns({
          ...PG_MATCHING,
          status: "'draft'::character varying",
          qty: "5",
          label: "'x'::character varying",
          createdAt: null,
        }),
      );

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "postgres")).toEqual({
        up: [
          `ALTER TABLE "scd_item" ALTER COLUMN "status" SET DEFAULT 'active'`,
          `ALTER TABLE "scd_item" ALTER COLUMN "qty" SET DEFAULT 0`,
          `ALTER TABLE "scd_item" ALTER COLUMN "label" DROP DEFAULT`,
          `ALTER TABLE "scd_item" ALTER COLUMN "createdAt" SET DEFAULT (CURRENT_TIMESTAMP)`,
        ],
        down: [
          `ALTER TABLE "scd_item" ALTER COLUMN "status" SET DEFAULT 'draft'::character varying`,
          `ALTER TABLE "scd_item" ALTER COLUMN "qty" SET DEFAULT 5`,
          `ALTER TABLE "scd_item" ALTER COLUMN "label" SET DEFAULT 'x'::character varying`,
          `ALTER TABLE "scd_item" ALTER COLUMN "createdAt" DROP DEFAULT`,
        ],
      });
    });

    it("sets a default after the column's type changes, and restores it after the type is reverted", async () => {
      const columns = pgColumns({ ...PG_MATCHING, qty: "5" });
      columns[2] = { ...columns[2], data_type: "bigint", numeric_precision: 64 };
      const { diff } = await diffOf("postgres", columns);

      const sql = new SchemaDiffMigrationGenerator().dryRun(diff, "postgres");
      expect(sql.up).toEqual([
        `ALTER TABLE "scd_item" ALTER COLUMN "qty" TYPE INTEGER`,
        `ALTER TABLE "scd_item" ALTER COLUMN "qty" SET DEFAULT 0`,
      ]);
      expect(sql.down).toEqual([
        `ALTER TABLE "scd_item" ALTER COLUMN "qty" TYPE bigint`,
        `ALTER TABLE "scd_item" ALTER COLUMN "qty" SET DEFAULT 5`,
      ]);
    });
  });

  describe("MySQL and MariaDB", () => {
    it("reports nothing on MariaDB when its quoted spellings are the declared defaults", async () => {
      const { diff } = await diffOf(
        "mysql",
        mySqlColumns({
          status: "'active'",
          qty: "0",
          visible: "1",
          legacy: "'by hand'",
          label: "NULL",
          createdAt: "current_timestamp()",
        }),
        "11.8.6-MariaDB-ubu2404",
      );

      expect(diff.alterColumns).toEqual([]);
      expect(diff.alterDefaults).toEqual([]);
    });

    it("reports nothing on MySQL when its bare spellings are the declared defaults", async () => {
      const { diff } = await diffOf(
        "mysql",
        mySqlColumns(
          { status: "active", qty: "0", visible: "1", legacy: "by hand", label: null, createdAt: "CURRENT_TIMESTAMP" },
          { createdAt: "DEFAULT_GENERATED" },
        ),
      );

      expect(diff.alterColumns).toEqual([]);
      expect(diff.alterDefaults).toEqual([]);
    });

    it("asks the server's version once per diff", async () => {
      const { queryRunner } = await diffOf("mysql", mySqlColumns({ status: "active" }));

      expect(
        queryRunner.query.mock.calls.filter(([input]) => input === "SELECT VERSION() AS version"),
      ).toHaveLength(1);
    });

    it("writes ALTER COLUMN SET DEFAULT with MySQL's 1/0 for a boolean, and restores the MySQL literal quoted", async () => {
      const { diff } = await diffOf(
        "mysql",
        mySqlColumns(
          { status: "draft", qty: "0", visible: "0", label: null, createdAt: "CURRENT_TIMESTAMP" },
          { createdAt: "DEFAULT_GENERATED" },
        ),
      );

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql")).toEqual({
        up: [
          "ALTER TABLE `scd_item` ALTER COLUMN `status` SET DEFAULT 'active'",
          "ALTER TABLE `scd_item` ALTER COLUMN `visible` SET DEFAULT 1",
        ],
        down: [
          "ALTER TABLE `scd_item` ALTER COLUMN `status` SET DEFAULT 'draft'",
          "ALTER TABLE `scd_item` ALTER COLUMN `visible` SET DEFAULT 0",
        ],
      });
    });

    it("writes SET DEFAULT NULL for a nullable column, which MySQL's DROP DEFAULT would leave with no default at all", async () => {
      const { diff } = await diffOf(
        "mysql",
        mySqlColumns(
          { status: "active", qty: "0", visible: "1", label: "x", createdAt: "CURRENT_TIMESTAMP" },
          { createdAt: "DEFAULT_GENERATED" },
        ),
      );

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql")).toEqual({
        up: ["ALTER TABLE `scd_item` ALTER COLUMN `label` SET DEFAULT NULL"],
        down: ["ALTER TABLE `scd_item` ALTER COLUMN `label` SET DEFAULT 'x'"],
      });
    });

    it("lets MODIFY COLUMN keep an undeclared default, and restore the previous one in down()", async () => {
      const { diff } = await diffOf(
        "mysql",
        mySqlColumns({ status: "'active'", qty: "0", visible: "1", legacy: "'by hand'", label: "NULL", createdAt: "current_timestamp()" }, {}, "varchar(10)"),
        "11.8.6-MariaDB",
      );

      expect(diff.alterDefaults).toEqual([]);
      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql")).toEqual({
        up: ["ALTER TABLE `scd_item` MODIFY COLUMN `legacy` VARCHAR(20) NULL DEFAULT 'by hand'"],
        down: ["ALTER TABLE `scd_item` MODIFY COLUMN `legacy` varchar(10) NULL DEFAULT 'by hand'"],
      });
    });

    it("leaves a default change on a column MODIFY COLUMN restates to that statement", async () => {
      const columns = mySqlColumns({ status: "'draft'", qty: "0", visible: "1", label: "NULL", createdAt: "current_timestamp()" }, {}, "varchar(20)");
      columns[1] = { ...columns[1], column_type: "varchar(10)", character_maximum_length: 10 };
      const { diff } = await diffOf("mysql", columns, "11.8.6-MariaDB");

      expect(diff.alterDefaults).toEqual([]);
      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql")).toEqual({
        up: ["ALTER TABLE `scd_item` MODIFY COLUMN `status` VARCHAR(20) NOT NULL DEFAULT 'active'"],
        down: ["ALTER TABLE `scd_item` MODIFY COLUMN `status` varchar(10) NOT NULL DEFAULT 'draft'"],
      });
    });
  });

  describe("SQLite", () => {
    it("reports no default change: SQLite cannot change one without recreating the table", async () => {
      const queryRunner = {
        query: jest.fn(async () => [
          { name: "id", type: "INTEGER", notnull: 1, pk: 1, dflt_value: null },
          { name: "status", type: "VARCHAR(20)", notnull: 1, pk: 0, dflt_value: "'draft'" },
        ]),
      };
      const diff = await new SchemaDiff().diff([Item], queryRunner, "sqlite", undefined, {
        detectDefaults: true,
      });

      expect(diff.alterDefaults).toBeUndefined();
    });

    it("refuses a hand-built default change", () => {
      const diff = createSchemaDiffResult({
        alterDefaults: [{ tableName: "scd_item", columnName: "status", defaultValue: "active" }],
      });

      expect(() => new SchemaDiffMigrationGenerator().dryRun(diff, "sqlite")).toThrow(
        /SQLite cannot change a column's default\. Affected: "scd_item"\."status"/,
      );
    });
  });
});
