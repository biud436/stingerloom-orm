/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SchemaDiffMigrationGenerator recreates the SQLite tables a diff lists in
 * `rebuildTables`. Each rebuild makes every change the diff has for its
 * table, so those changes are not written again on their own. up() builds the
 * table as the entity declares it, and carries along what the database has
 * that the entity does not declare. down() builds it from the CREATE TABLE
 * statement the database had.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, PrimaryGeneratedColumn, RelationColumn } from "../../src";
import {
  createSchemaDiffResult,
  SchemaDiffResult,
  SqliteColumn,
  TableRebuild,
} from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";

@Entity({ name: "ssr_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "ssr_pet" })
class Pet {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20, default: "dog" }) kind!: string;
  @Column({ type: "varchar", length: 20, nullable: true }) name!: string | null;
  @Column({ type: "int", default: 0 }) age!: number;
  @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

const column = (name: string, type: string, extra: Partial<SqliteColumn> = {}): SqliteColumn => ({
  name,
  type,
  notNull: false,
  defaultValue: null,
  primaryKey: 0,
  hidden: 0,
  ...extra,
});

const OLD_PET =
  `CREATE TABLE "ssr_pet" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "kind" TEXT(20) NOT NULL DEFAULT 'cat', ` +
  `"nick" TEXT(20) NULL, "owner_id" INTEGER NULL, "note" TEXT NOT NULL DEFAULT 'none', ` +
  `FOREIGN KEY ("owner_id") REFERENCES "ssr_owner" ("id"), FOREIGN KEY ("note") REFERENCES "ssr_note" ("text"), UNIQUE ("kind", "note"))`;

/** The diff `migrate:generate` makes for Pet against the old table. */
function petDiff(rebuild: Partial<TableRebuild> = {}): SchemaDiffResult {
  return createSchemaDiffResult({
    addColumns: [
      { tableName: "ssr_pet", columnName: "age", columnType: "INTEGER", defaultValue: 0, nullable: false },
      { tableName: "ssr_other", columnName: "flag", columnType: "INTEGER", nullable: true },
    ],
    renamedColumns: [
      { tableName: "ssr_pet", oldColumnName: "nick", newColumnName: "name", columnType: "TEXT(20)", reason: "hint" } as any,
    ],
    alterDefaults: [{ tableName: "ssr_pet", columnName: "kind", defaultValue: "dog", currentDefault: "'cat'" }],
    alterForeignKeys: [
      {
        tableName: "ssr_pet",
        constraintName: "fk_x",
        current: { onDelete: "NO ACTION", onUpdate: "NO ACTION" },
        definition: "",
        entity: Pet,
      },
    ],
    rebuildTables: [
      {
        tableName: "ssr_pet",
        entity: Pet,
        definition: OLD_PET,
        columns: [
          column("id", "INTEGER", { primaryKey: 1 }),
          column("kind", "TEXT(20)", { notNull: true, defaultValue: "'cat'" }),
          column("nick", "TEXT(20)"),
          column("owner_id", "INTEGER"),
          column("note", "TEXT", { notNull: true, defaultValue: "'none'" }),
        ],
        indexes: [
          { name: "ix_nick", definition: `CREATE INDEX "ix_nick" ON "ssr_pet" ("nick")`, columns: ["nick"] },
          {
            name: "ix_note_partial",
            definition: `CREATE INDEX "ix_note_partial" ON "ssr_pet" ("note") WHERE "note" <> ''`,
            columns: ["note"],
          },
        ],
        triggers: [{ name: "tr_pet", definition: `CREATE TRIGGER "tr_pet" AFTER INSERT ON "ssr_pet" BEGIN SELECT 1; END` }],
        foreignKeys: [
          {
            columns: ["owner_id"],
            referencedTable: "ssr_owner",
            referencedColumns: ["id"],
            onDelete: "NO ACTION",
            onUpdate: "NO ACTION",
          },
          {
            columns: ["note"],
            referencedTable: "ssr_note",
            referencedColumns: ["text"],
            onDelete: "NO ACTION",
            onUpdate: "NO ACTION",
          },
        ],
        uniqueConstraints: [["kind", "note"]],
        ...rebuild,
      },
    ],
    rebuildViews: [
      { name: "v_a", definition: `CREATE VIEW "v_a" AS SELECT 1` },
      { name: "v_b", definition: `CREATE VIEW "v_b" AS SELECT * FROM "v_a"` },
    ],
  });
}

const generator = () => new SchemaDiffMigrationGenerator();

describe("SchemaDiffMigrationGenerator: SQLite table rebuilds", () => {
  it("wraps the migration in its own transaction with foreign keys off", () => {
    const { up, down } = generator().dryRun(petDiff(), "sqlite");

    for (const statements of [up, down]) {
      expect(statements.slice(0, 2)).toEqual(["PRAGMA foreign_keys = OFF", "BEGIN"]);
      expect(statements.slice(-3)).toEqual(["PRAGMA foreign_key_check", "COMMIT", "PRAGMA foreign_keys = ON"]);
    }
  });

  it("writes the rebuilt table's changes only through the rebuild, and other tables' as before", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");

    expect(up).toContain(`ALTER TABLE "ssr_other" ADD COLUMN "flag" INTEGER NULL`);
    expect(up.filter((statement) => /ALTER TABLE "ssr_pet" (ADD|RENAME) COLUMN/.test(statement))).toEqual([]);
  });

  it("builds the table as declared, with the columns, foreign keys and UNIQUE constraints the entity does not declare", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");
    const create = up.find((statement) => statement.startsWith(`CREATE TABLE "__stingerloom_rebuild_ssr_pet"`));

    expect(create).toMatch(/"kind" TEXT\(20\) NOT NULL DEFAULT 'dog'/);
    expect(create).toMatch(/"age" INTEGER NOT NULL DEFAULT 0/);
    // Kept as the database had them, after the declared columns.
    expect(create).toMatch(/"owner_id" INTEGER NULL, "note" TEXT NOT NULL DEFAULT 'none', CONSTRAINT/);
    expect(create).toMatch(/FOREIGN KEY \("owner_id"\) REFERENCES "ssr_owner" \("id"\) ON DELETE CASCADE/);
    expect(create).toContain(
      `FOREIGN KEY ("note") REFERENCES "ssr_note" ("text") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    expect(create).toContain(`UNIQUE ("kind", "note")`);
    // The old constraint on owner_id is the declared one, so it is not kept.
    expect(create!.match(/FOREIGN KEY \("owner_id"\)/g)).toHaveLength(1);
  });

  it("copies each column from its old name, and leaves a column this migration adds to its default", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");

    expect(up).toContain(
      `INSERT INTO "__stingerloom_rebuild_ssr_pet" ("id", "kind", "name", "owner_id", "note") ` +
        `SELECT "id", "kind", "nick", "owner_id", "note" FROM "ssr_pet"`,
    );
  });

  it("carries the AUTOINCREMENT sequence, then swaps the tables", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");
    const at = up.indexOf(`DROP TABLE "ssr_pet"`);

    expect(up.slice(at - 2, at + 2)).toEqual([
      `DELETE FROM sqlite_sequence WHERE name = '__stingerloom_rebuild_ssr_pet'`,
      `INSERT INTO sqlite_sequence (name, seq) SELECT '__stingerloom_rebuild_ssr_pet', seq FROM sqlite_sequence WHERE name = 'ssr_pet'`,
      `DROP TABLE "ssr_pet"`,
      `ALTER TABLE "__stingerloom_rebuild_ssr_pet" RENAME TO "ssr_pet"`,
    ]);
  });

  it("creates the indexes again, a renamed column's under its new name, and keeps a partial index's statement", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");

    expect(up).toContain(`CREATE INDEX "ix_nick" ON "ssr_pet" ("name")`);
    expect(up).toContain(`CREATE INDEX "ix_note_partial" ON "ssr_pet" ("note") WHERE "note" <> ''`);
    expect(up).toContain(`CREATE TRIGGER "tr_pet" AFTER INSERT ON "ssr_pet" BEGIN SELECT 1; END`);
  });

  it("drops the views first, in reverse, and creates them after, in order", () => {
    const { up } = generator().dryRun(petDiff(), "sqlite");

    const first = up.indexOf(`DROP VIEW IF EXISTS "v_b"`);
    expect(up.slice(first, first + 3)).toEqual([
      `DROP VIEW IF EXISTS "v_b"`,
      `DROP VIEW IF EXISTS "v_a"`,
      expect.stringMatching(/^CREATE TABLE "__stingerloom_rebuild_ssr_pet"/),
    ]);
    expect(up.slice(-5, -3)).toEqual([
      `CREATE VIEW "v_a" AS SELECT 1`,
      `CREATE VIEW "v_b" AS SELECT * FROM "v_a"`,
    ]);
  });

  it("restores the old table in down() from its statement, copying back under the old names", () => {
    const { down } = generator().dryRun(petDiff(), "sqlite");

    expect(down).toContain(OLD_PET.replace(`CREATE TABLE "ssr_pet" (`, `CREATE TABLE "__stingerloom_rebuild_ssr_pet" (`));
    expect(down).toContain(
      `INSERT INTO "__stingerloom_rebuild_ssr_pet" ("id", "kind", "nick", "owner_id", "note") ` +
        `SELECT "id", "kind", "name", "owner_id", "note" FROM "ssr_pet"`,
    );
    expect(down).toContain(`CREATE INDEX "ix_nick" ON "ssr_pet" ("nick")`);
  });

  it.each([
    [`CREATE TABLE ssr_pet (id INTEGER PRIMARY KEY)`],
    [`CREATE TABLE IF NOT EXISTS "ssr_pet"(id INTEGER PRIMARY KEY)`],
    ["CREATE TABLE `ssr_pet` (id INTEGER PRIMARY KEY)"],
    [`create table [ssr_pet] (id INTEGER PRIMARY KEY)`],
  ])("reads the table name of %s", (definition) => {
    const { down } = generator().dryRun(
      petDiff({ definition, columns: [column("id", "INTEGER", { primaryKey: 1 })], indexes: [], triggers: [] }),
      "sqlite",
    );

    expect(down).toContain(`CREATE TABLE "__stingerloom_rebuild_ssr_pet" (id INTEGER PRIMARY KEY)`);
  });

  it("refuses to drop a generated column the entity does not declare", () => {
    const diff = petDiff({
      columns: [column("id", "INTEGER", { primaryKey: 1 }), column("total", "INTEGER", { hidden: 2 })],
    });

    expect(() => generator().dryRun(diff, "sqlite")).toThrow(
      /Cannot recreate the SQLite table "ssr_pet": Pet does not declare its generated column "total"/,
    );
  });

  it("declares in the migration file that it runs outside the runner's transaction", () => {
    const file = generator().generate(petDiff(), "sqlite");

    expect(file).toContain("readonly transaction = false;");
    expect(file).toContain("await query(`PRAGMA foreign_keys = ${foreignKeys}`);");
    expect(file).toContain("// ssr_pet: recreated, since SQLite cannot");
  });

  it("warns in the migration file about a CHECK constraint the new table lacks", () => {
    const file = generator().generate(
      petDiff({ definition: OLD_PET.replace(`UNIQUE ("kind", "note")`, `CHECK ("age" >= 0)`) }),
      "sqlite",
    );

    expect(file).toContain("// ssr_pet: the new table has no CHECK constraint or COLLATE clause the old one had.");
  });

  it("leaves other dialects and a diff without rebuilds as they were", () => {
    const plain = createSchemaDiffResult({
      addColumns: [{ tableName: "ssr_other", columnName: "flag", columnType: "INTEGER", nullable: true }],
    });

    expect(generator().dryRun(plain, "sqlite").up).toEqual([
      `ALTER TABLE "ssr_other" ADD COLUMN "flag" INTEGER NULL`,
    ]);
    expect(generator().generate(plain, "sqlite")).not.toContain("transaction = false");
  });
});
