/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SchemaDiffMigrationGenerator writes the indexes and foreign key
 * constraints a diff found missing on existing tables (`addIndexes`,
 * `addForeignKeys`): the statements `synchronize` would run on those
 * tables, after the columns they use exist, and a down() that removes them
 * before anything else.
 */
import "reflect-metadata";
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
  SchemaDiffResult,
} from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";
import { SchemaGenerator } from "../../src/core/generators/SchemaGenerator";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

@Entity({ name: "mgei_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "mgei_item" })
@UniqueIndex(["code"])
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

const FK = new DefaultNamingStrategy().foreignKeyName("mgei_item", "owner_id", "mgei_owner");

/** Item gained its index, its unique index and its owner relation. */
function itemDiff(): SchemaDiffResult {
  return createSchemaDiffResult({
    addColumns: [
      {
        tableName: "mgei_item",
        columnName: "owner_id",
        columnType: "INTEGER",
        nullable: true,
      },
    ],
    addIndexes: [
      { tableName: "mgei_item", indexName: "INDEX_mgei_item_code", entity: Item },
      { tableName: "mgei_item", indexName: "uq_mgei_item_code", entity: Item },
    ],
    addForeignKeys: [{ tableName: "mgei_item", constraintName: FK, entity: Item }],
  });
}

describe("SchemaDiffMigrationGenerator: indexes and foreign keys of existing tables", () => {
  it("writes PostgreSQL's after the column they use, and drops them first", () => {
    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(itemDiff(), "postgres");

    expect(up).toEqual([
      `ALTER TABLE "mgei_item" ADD COLUMN "owner_id" INTEGER NULL`,
      `CREATE INDEX IF NOT EXISTS "INDEX_mgei_item_code" ON "public"."mgei_item" ("code")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_mgei_item_code" ON "public"."mgei_item" ("code")`,
      `ALTER TABLE "public"."mgei_item" ADD CONSTRAINT "${FK}" FOREIGN KEY ("owner_id") REFERENCES "public"."mgei_owner"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    ]);
    expect(down).toEqual([
      `ALTER TABLE "public"."mgei_item" DROP CONSTRAINT IF EXISTS "${FK}"`,
      `DROP INDEX IF EXISTS "public"."uq_mgei_item_code"`,
      `DROP INDEX IF EXISTS "public"."INDEX_mgei_item_code"`,
      `ALTER TABLE "mgei_item" DROP COLUMN "owner_id"`,
    ]);
  });

  it("writes MySQL's with DROP INDEX … ON and DROP FOREIGN KEY", () => {
    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(itemDiff(), "mysql");

    expect(up.slice(1)).toEqual([
      "CREATE INDEX `INDEX_mgei_item_code` ON `mgei_item` (`code`)",
      "CREATE UNIQUE INDEX `uq_mgei_item_code` ON `mgei_item` (`code`)",
      `ALTER TABLE \`mgei_item\` ADD CONSTRAINT \`${FK}\` FOREIGN KEY (\`owner_id\`) REFERENCES \`mgei_owner\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
    ]);
    expect(down.slice(0, 3)).toEqual([
      `ALTER TABLE \`mgei_item\` DROP FOREIGN KEY \`${FK}\``,
      "DROP INDEX `uq_mgei_item_code` ON `mgei_item`",
      "DROP INDEX `INDEX_mgei_item_code` ON `mgei_item`",
    ]);
  });

  it("writes SQLite's indexes", () => {
    const diff = itemDiff();
    diff.addForeignKeys = [];
    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(diff, "sqlite");

    expect(up.slice(1)).toEqual([
      `CREATE INDEX IF NOT EXISTS "INDEX_mgei_item_code" ON "mgei_item" ("code")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_mgei_item_code" ON "mgei_item" ("code")`,
    ]);
    expect(down.slice(0, 2)).toEqual([
      `DROP INDEX IF EXISTS "uq_mgei_item_code"`,
      `DROP INDEX IF EXISTS "INDEX_mgei_item_code"`,
    ]);
  });

  it("puts the same statements in the migration file", () => {
    const generator = new SchemaDiffMigrationGenerator();
    const content = generator.generate(itemDiff(), "postgres");
    const { up, down } = generator.dryRun(itemDiff(), "postgres");

    const body = (method: string) => {
      const lines = content.slice(content.indexOf(`async ${method}(`)).split("\n");
      return lines
        .slice(1, lines.indexOf("  }"))
        .map((line) => line.trim());
    };
    const wrap = (statement: string) =>
      `await query(\`${statement.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$/g, "\\$")}\`);`;

    expect(body("up")).toEqual(up.map(wrap));
    expect(body("down")).toEqual(down.map(wrap));
  });

  it("creates them after a rename, so an index can name the renamed column", () => {
    const diff = createSchemaDiffResult({
      renamedColumns: [
        {
          tableName: "mgei_item",
          oldColumnName: "sku",
          newColumnName: "code",
          columnType: "VARCHAR(20)",
        },
      ],
      addIndexes: [
        { tableName: "mgei_item", indexName: "INDEX_mgei_item_code", entity: Item },
      ],
    });
    const generator = new SchemaDiffMigrationGenerator();

    for (const out of [
      generator.dryRun(diff, "postgres").up,
      generator.generate(diff, "postgres").split("\n").filter((l) => l.includes("await query(")),
    ]) {
      const rename = out.findIndex((s) => s.includes("RENAME COLUMN"));
      const index = out.findIndex((s) => s.includes("CREATE INDEX"));
      expect(rename).toBeGreaterThanOrEqual(0);
      expect(index).toBeGreaterThan(rename);
    }
  });

  it("creates them after the tables the same migration creates", () => {
    @Entity({ name: "mgei_team" })
    class Team {
      @PrimaryGeneratedColumn() id!: number;
    }
    @Entity({ name: "mgei_member" })
    class Member {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => Team, () => undefined)
      @RelationColumn({ name: "team_id" })
      team!: Team;
    }
    const fk = new DefaultNamingStrategy().foreignKeyName("mgei_member", "team_id", "mgei_team");
    const diff = createSchemaDiffResult({
      addTables: ["mgei_team"],
      addTableEntityMap: { mgei_team: Team },
      addColumns: [
        { tableName: "mgei_member", columnName: "team_id", columnType: "INTEGER", nullable: true },
      ],
      addForeignKeys: [{ tableName: "mgei_member", constraintName: fk, entity: Member }],
    });

    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(diff, "mysql");

    const created = up.findIndex((s) => s.includes("CREATE TABLE IF NOT EXISTS `mgei_team`"));
    expect(created).toBeGreaterThanOrEqual(0);
    expect(created).toBeLessThan(up.length - 1);
    expect(up[up.length - 1]).toContain(`ADD CONSTRAINT \`${fk}\``);
    // The constraint goes before the table it references.
    expect(down[0]).toBe(`ALTER TABLE \`mgei_member\` DROP FOREIGN KEY \`${fk}\``);
    expect(down[down.length - 1]).toBe("DROP TABLE IF EXISTS `mgei_team`");
  });

  it("renders the names with the naming strategy it is given", () => {
    const strategy = new DefaultNamingStrategy();
    strategy.indexName = (table, column) => `ix__${table}__${column}`;
    const diff = createSchemaDiffResult({
      addIndexes: [{ tableName: "mgei_item", indexName: "ix__mgei_item__code", entity: Item }],
    });

    const { up } = new SchemaDiffMigrationGenerator(undefined, undefined, strategy).dryRun(
      diff,
      "sqlite",
    );

    expect(up).toEqual([
      `CREATE INDEX IF NOT EXISTS "ix__mgei_item__code" ON "mgei_item" ("code")`,
    ]);
  });

  it("writes the same statements as SchemaGenerator", () => {
    const sg = new SchemaGenerator({ dialect: "postgres" });
    const defs = [...sg.generateIndexDefs(Item), ...sg.generateForeignKeyDefs(Item)];
    const diff = createSchemaDiffResult({
      addIndexes: sg
        .generateIndexDefs(Item)
        .map((def) => ({ tableName: "mgei_item", indexName: def.name, entity: Item })),
      addForeignKeys: sg
        .generateForeignKeyDefs(Item)
        .map((def) => ({ tableName: "mgei_item", constraintName: def.name, entity: Item })),
    });

    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(diff, "postgres");

    expect(up).toEqual(defs.map((def) => def.ddl));
    expect(down).toEqual([...defs].reverse().map((def) => def.drop));
  });

  describe("MySQL: an index a constraint already uses", () => {
    @Entity({ name: "mgei_link" })
    @Index(["owner", "code"])
    @Index(["code", "owner"])
    class Link {
      @PrimaryGeneratedColumn() id!: number;
      @Index() @Column({ type: "varchar", length: 20 }) code!: string;
      @ManyToOne(() => Owner, () => undefined)
      @RelationColumn({ name: "owner_id" })
      owner!: Owner;
    }
    Index()(Link.prototype, "owner");

    const fk = new DefaultNamingStrategy().foreignKeyName("mgei_link", "owner_id", "mgei_owner");
    const sg = new SchemaGenerator({ dialect: "mysql" });
    const [fkDef] = sg.generateForeignKeyDefs(Link);
    const indexChange = (indexName: string) => ({
      tableName: "mgei_link",
      indexName,
      entity: Link,
    });

    it("drops it with the constraint taken off and put back", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [indexChange("INDEX_mgei_link_owner_id")],
      });

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql").down).toEqual([
        `ALTER TABLE \`mgei_link\` DROP FOREIGN KEY \`${fk}\``,
        "DROP INDEX `INDEX_mgei_link_owner_id` ON `mgei_link`",
        fkDef.ddl,
      ]);
    });

    it("does the same for a composite index that leads with the column", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [indexChange("idx_mgei_link_owner_id_code")],
      });

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql").down).toEqual([
        `ALTER TABLE \`mgei_link\` DROP FOREIGN KEY \`${fk}\``,
        "DROP INDEX `idx_mgei_link_owner_id_code` ON `mgei_link`",
        fkDef.ddl,
      ]);
    });

    it("drops an index that does not lead with the column directly", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [
          indexChange("INDEX_mgei_link_code"),
          indexChange("idx_mgei_link_code_owner_id"),
        ],
      });

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql").down).toEqual([
        "DROP INDEX `idx_mgei_link_code_owner_id` ON `mgei_link`",
        "DROP INDEX `INDEX_mgei_link_code` ON `mgei_link`",
      ]);
    });

    it("drops it directly when the same migration adds the constraint", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [indexChange("INDEX_mgei_link_owner_id")],
        addForeignKeys: [{ tableName: "mgei_link", constraintName: fk, entity: Link }],
      });

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql").down).toEqual([
        `ALTER TABLE \`mgei_link\` DROP FOREIGN KEY \`${fk}\``,
        "DROP INDEX `INDEX_mgei_link_owner_id` ON `mgei_link`",
      ]);
    });

    it("drops it directly on PostgreSQL, where a constraint needs no index", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [indexChange("INDEX_mgei_link_owner_id")],
      });

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "postgres").down).toEqual([
        `DROP INDEX IF EXISTS "public"."INDEX_mgei_link_owner_id"`,
      ]);
    });

    it("writes the same statements in the migration file", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [indexChange("INDEX_mgei_link_owner_id")],
      });
      const content = new SchemaDiffMigrationGenerator().generate(diff, "mysql");
      const down = content.slice(content.indexOf("async down("));

      expect(down.indexOf("DROP FOREIGN KEY")).toBeLessThan(down.indexOf("DROP INDEX"));
      expect(down.indexOf("DROP INDEX")).toBeLessThan(down.indexOf("ADD CONSTRAINT"));
    });
  });

  describe("a hand-built diff", () => {
    it("fails on an index the entity does not declare", () => {
      const diff = createSchemaDiffResult({
        addIndexes: [{ tableName: "mgei_item", indexName: "INDEX_mgei_item_qty", entity: Item }],
      });

      let error: unknown;
      try {
        new SchemaDiffMigrationGenerator().dryRun(diff, "postgres");
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(OrmError);
      expect((error as OrmError).code).toBe(OrmErrorCode.SCHEMA_ERROR);
      expect((error as OrmError).message).toMatch(
        /^Cannot generate index "INDEX_mgei_item_qty" on "mgei_item": Item declares no index by that name/,
      );
      expect((error as OrmError).message).toContain(
        "Pass the same naming strategy to SchemaDiffMigrationGenerator",
      );
    });

    it("fails on a constraint named under another naming strategy", () => {
      const diff = createSchemaDiffResult({
        addForeignKeys: [
          { tableName: "mgei_item", constraintName: "fk_custom", entity: Item },
        ],
      });

      expect(() =>
        new SchemaDiffMigrationGenerator().generate(diff, "mysql"),
      ).toThrow(/Cannot generate foreign key constraint "fk_custom" on "mgei_item"/);
    });

    it("refuses a foreign key constraint on an existing SQLite table", () => {
      const diff = createSchemaDiffResult({
        addForeignKeys: [{ tableName: "mgei_item", constraintName: FK, entity: Item }],
      });

      let error: unknown;
      try {
        new SchemaDiffMigrationGenerator().dryRun(diff, "sqlite");
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(OrmError);
      expect((error as OrmError).code).toBe(OrmErrorCode.UNSUPPORTED_OPERATION);
    });

    it("writes nothing for a diff without the new lists", () => {
      const diff = createSchemaDiffResult();
      delete diff.addIndexes;
      delete diff.addForeignKeys;

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "postgres")).toEqual({
        up: [],
        down: [],
      });
    });
  });
});
