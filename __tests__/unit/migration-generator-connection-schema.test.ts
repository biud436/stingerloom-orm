/**
 * SchemaDiffMigrationGenerator qualifies what it creates on PostgreSQL with
 * the connection's `schema`, and `down()` drops a new enum type after the
 * columns and tables that use it.
 *
 * The generator rendered CREATE TABLE, indexes and foreign keys through a
 * SchemaGenerator that named `public` whatever the connection used, so a
 * migration generated for a connection with `schema: "app"` created its
 * tables in `public`. And `down()` dropped new enum types first, which
 * PostgreSQL refuses while a column still has the type.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../src";
import { createSchemaDiffResult } from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";

@Entity({ name: "mgcs_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "mgcs_thing" })
class Thing {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  @ManyToOne(() => Owner, () => undefined)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

@Entity({ name: "mgcs_pinned", schema: "elsewhere" })
class Pinned {
  @PrimaryGeneratedColumn() id!: number;
}

const FK = new DefaultNamingStrategy().foreignKeyName("mgcs_thing", "owner_id", "mgcs_owner");

const newTables = () =>
  createSchemaDiffResult({
    addTables: ["mgcs_owner", "mgcs_pinned"],
    addTableEntityMap: { mgcs_owner: Owner, mgcs_pinned: Pinned },
  });

const existingTable = () =>
  createSchemaDiffResult({
    addIndexes: [{ tableName: "mgcs_thing", indexName: "INDEX_mgcs_thing_code", entity: Thing }],
    addForeignKeys: [{ tableName: "mgcs_thing", constraintName: FK, entity: Thing }],
  });

describe("SchemaDiffMigrationGenerator: the connection's schema", () => {
  const withSchema = new SchemaDiffMigrationGenerator(undefined, undefined, undefined, "app");

  it("creates new tables in it", () => {
    expect(withSchema.dryRun(newTables(), "postgres").up).toEqual([
      `CREATE TABLE IF NOT EXISTS "app"."mgcs_owner" ("id" SERIAL NOT NULL PRIMARY KEY)`,
      `CREATE TABLE IF NOT EXISTS "elsewhere"."mgcs_pinned" ("id" SERIAL NOT NULL PRIMARY KEY)`,
    ]);
  });

  it("adds indexes and constraints to an existing table in it, and drops them there", () => {
    const { up, down } = withSchema.dryRun(existingTable(), "postgres");

    expect(up).toEqual([
      `CREATE INDEX IF NOT EXISTS "INDEX_mgcs_thing_code" ON "app"."mgcs_thing" ("code")`,
      `ALTER TABLE "app"."mgcs_thing" ADD CONSTRAINT "${FK}" FOREIGN KEY ("owner_id") REFERENCES "app"."mgcs_owner"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
    expect(down).toEqual([
      `ALTER TABLE "app"."mgcs_thing" DROP CONSTRAINT IF EXISTS "${FK}"`,
      `DROP INDEX IF EXISTS "app"."INDEX_mgcs_thing_code"`,
    ]);
  });

  it("writes the same statements in the migration file", () => {
    const content = withSchema.generate(existingTable(), "postgres");

    expect(content).toContain(`ON "app"."mgcs_thing" ("code")`);
    expect(content).toContain(`DROP INDEX IF EXISTS "app"."INDEX_mgcs_thing_code"`);
    expect(content).not.toContain(`"public"`);
  });

  it("names public without one, as before", () => {
    const { up } = new SchemaDiffMigrationGenerator().dryRun(newTables(), "postgres");

    expect(up[0]).toBe(
      `CREATE TABLE IF NOT EXISTS "public"."mgcs_owner" ("id" SERIAL NOT NULL PRIMARY KEY)`,
    );
  });

  it("leaves the dialects without schemas alone", () => {
    const { up } = withSchema.dryRun(existingTable(), "mysql");

    expect(up[0]).toBe("CREATE INDEX `INDEX_mgcs_thing_code` ON `mgcs_thing` (`code`)");
  });
});

describe("SchemaDiffMigrationGenerator: down() and new enum types", () => {
  const enumDiff = () =>
    createSchemaDiffResult({
      addTables: ["mgcs_owner"],
      addTableEntityMap: { mgcs_owner: Owner },
      addColumns: [
        {
          tableName: "mgcs_thing",
          columnName: "status",
          columnType: `"mgcs_thing_status_enum"`,
          nullable: true,
        },
      ],
      enumChanges: [
        {
          enumName: "mgcs_thing_status_enum",
          addValues: ["open", "closed"],
          removeValues: [],
          isNew: true,
        },
      ],
    });

  it("drops the type after the columns and tables that use it", () => {
    const { up, down } = new SchemaDiffMigrationGenerator().dryRun(enumDiff(), "postgres");

    expect(up[0]).toBe(`CREATE TYPE "mgcs_thing_status_enum" AS ENUM (E'open', E'closed')`);
    expect(down).toEqual([
      `ALTER TABLE "mgcs_thing" DROP COLUMN "status"`,
      `DROP TABLE IF EXISTS "mgcs_owner"`,
      `DROP TYPE IF EXISTS "mgcs_thing_status_enum"`,
    ]);
  });

  it("does the same in the migration file", () => {
    const content = new SchemaDiffMigrationGenerator().generate(enumDiff(), "postgres");
    const down = content.slice(content.indexOf("async down("));

    expect(down.indexOf("DROP COLUMN")).toBeLessThan(down.indexOf("DROP TYPE"));
    expect(down.indexOf("DROP TABLE")).toBeLessThan(down.indexOf("DROP TYPE"));
  });
});
