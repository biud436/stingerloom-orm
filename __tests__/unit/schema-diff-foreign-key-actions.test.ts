/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * With `detectForeignKeys`, `SchemaDiff.diff()` reports in `alterForeignKeys`
 * the constraints an existing table has with other `onDelete` / `onUpdate`
 * actions than the relation declares. SchemaDiffMigrationGenerator drops each
 * one and adds it again: in up() as the entity declares it, in down() with
 * the definition the catalog gave.
 *
 * A relation that declares no action means NO ACTION. MySQL and MariaDB
 * treat NO ACTION and RESTRICT alike, and MariaDB reports an action left out
 * as RESTRICT, so the comparison takes them as one there.
 */
import "reflect-metadata";
import {
  Entity,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../src";
import {
  createSchemaDiffResult,
  SchemaDiff,
} from "../../src/core/generators/SchemaDiff";
import { SchemaDiffMigrationGenerator } from "../../src/core/generators/SchemaDiffMigrationGenerator";
import { SchemaDialect, SchemaGenerator } from "../../src/core/generators/SchemaGenerator";

@Entity({ name: "sdfa_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "sdfa_pet" })
class Pet {
  @PrimaryGeneratedColumn() id!: number;
  @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

@Entity({ name: "sdfa_pet" })
class PlainPet {
  @PrimaryGeneratedColumn() id!: number;
  @ManyToOne(() => Owner, () => undefined)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

const fkName = (entity: any, dialect: SchemaDialect) =>
  new SchemaGenerator({ dialect }).generateForeignKeyDefs(entity)[0].name;

/** The catalog: both tables exist; sdfa_pet has the given constraint rows. */
function runner(dialect: SchemaDialect, foreignKeys: object[]) {
  return {
    query: jest.fn(async (input: any) => {
      const text: string = typeof input === "string" ? input : (input.sql ?? input.text);
      const values: unknown[] = typeof input === "string" ? [] : (input.values ?? []);
      const table = values[values.length - 1];
      if (/information_schema\.columns/i.test(text)) {
        return (table === "sdfa_pet" ? ["id", "owner_id"] : ["id"]).map((name) => ({
          column_name: name,
          data_type: dialect === "mysql" ? "int" : "integer",
          is_nullable: name === "id" ? "NO" : "YES",
        }));
      }
      if (/REFERENTIAL_CONSTRAINTS|con\.contype = 'f'/.test(text)) {
        return table === "sdfa_pet" ? foreignKeys : [];
      }
      return [];
    }),
  };
}

async function diffOf(dialect: SchemaDialect, entity: any, foreignKeys: object[]) {
  return new SchemaDiff().diff([Owner, entity], runner(dialect, foreignKeys), dialect, undefined, {
    detectForeignKeys: true,
  });
}

describe("SchemaDiff foreign key actions", () => {
  describe("PostgreSQL", () => {
    const pgRow = (deleteAction: string, updateAction = "a") => ({
      name: fkName(Pet, "postgres"),
      delete_action: deleteAction,
      update_action: updateAction,
      definition: "FOREIGN KEY (owner_id) REFERENCES sdfa_owner(id)",
    });

    it("reports nothing when the constraint has the declared actions", async () => {
      const diff = await diffOf("postgres", Pet, [pgRow("c")]);

      expect(diff.addForeignKeys).toEqual([]);
      expect(diff.alterForeignKeys).toEqual([]);
    });

    it("reports a constraint whose ON DELETE differs, with the actions and definition it has", async () => {
      const diff = await diffOf("postgres", Pet, [pgRow("a")]);

      expect(diff.addForeignKeys).toEqual([]);
      expect(diff.alterForeignKeys).toEqual([
        {
          tableName: "sdfa_pet",
          constraintName: fkName(Pet, "postgres"),
          current: { onDelete: "NO ACTION", onUpdate: "NO ACTION" },
          definition: "FOREIGN KEY (owner_id) REFERENCES sdfa_owner(id)",
          entity: Pet,
        },
      ]);
    });

    it("tells RESTRICT from NO ACTION, which PostgreSQL checks at different times", async () => {
      const diff = await diffOf("postgres", PlainPet, [pgRow("r")]);

      expect(diff.alterForeignKeys).toHaveLength(1);
    });

    it("drops the constraint and adds it as declared in up(), and as it was in down()", async () => {
      const diff = await diffOf("postgres", Pet, [pgRow("a")]);
      const name = fkName(Pet, "postgres");

      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "postgres")).toEqual({
        up: [
          `ALTER TABLE "public"."sdfa_pet" DROP CONSTRAINT IF EXISTS "${name}"`,
          `ALTER TABLE "public"."sdfa_pet" ADD CONSTRAINT "${name}" FOREIGN KEY ("owner_id") REFERENCES "public"."sdfa_owner"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
        ],
        down: [
          `ALTER TABLE "public"."sdfa_pet" DROP CONSTRAINT IF EXISTS "${name}"`,
          `ALTER TABLE "public"."sdfa_pet" ADD CONSTRAINT "${name}" FOREIGN KEY (owner_id) REFERENCES sdfa_owner(id)`,
        ],
      });
    });

    it("says in the migration file why the constraint is dropped", async () => {
      const diff = await diffOf("postgres", Pet, [pgRow("a")]);

      expect(new SchemaDiffMigrationGenerator().generate(diff, "postgres")).toContain(
        `// ${fkName(Pet, "postgres")}: Pet declares other onDelete / onUpdate actions`,
      );
    });
  });

  describe("MySQL and MariaDB", () => {
    const myRow = (deleteRule: string, updateRule = deleteRule) => ({
      name: fkName(Pet, "mysql"),
      delete_rule: deleteRule,
      update_rule: updateRule,
      referenced_table: "sdfa_owner",
      columns: "owner_id",
      referenced_columns: "id",
    });

    it("takes RESTRICT for the NO ACTION a relation without actions declares", async () => {
      expect((await diffOf("mysql", PlainPet, [myRow("RESTRICT")])).alterForeignKeys).toEqual([]);
      expect((await diffOf("mysql", PlainPet, [myRow("NO ACTION")])).alterForeignKeys).toEqual([]);
    });

    it("reports a constraint whose ON DELETE differs, with its definition put together from the catalog", async () => {
      const diff = await diffOf("mysql", Pet, [myRow("RESTRICT")]);
      const name = fkName(Pet, "mysql");

      expect(diff.alterForeignKeys).toEqual([
        expect.objectContaining({
          constraintName: name,
          current: { onDelete: "RESTRICT", onUpdate: "RESTRICT" },
          definition:
            "FOREIGN KEY (`owner_id`) REFERENCES `sdfa_owner` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT",
        }),
      ]);
      expect(new SchemaDiffMigrationGenerator().dryRun(diff, "mysql")).toEqual({
        up: [
          `ALTER TABLE \`sdfa_pet\` DROP FOREIGN KEY \`${name}\``,
          `ALTER TABLE \`sdfa_pet\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`owner_id\`) REFERENCES \`sdfa_owner\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
        ],
        down: [
          `ALTER TABLE \`sdfa_pet\` DROP FOREIGN KEY \`${name}\``,
          `ALTER TABLE \`sdfa_pet\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`owner_id\`) REFERENCES \`sdfa_owner\` (\`id\`) ON DELETE RESTRICT ON UPDATE RESTRICT`,
        ],
      });
    });

    it("qualifies the referenced table in the definition when it is in another database", async () => {
      const diff = await diffOf("mysql", Pet, [{ ...myRow("RESTRICT"), referenced_schema: "other_db" }]);

      expect(diff.alterForeignKeys![0].definition).toBe(
        "FOREIGN KEY (`owner_id`) REFERENCES `other_db`.`sdfa_owner` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT",
      );
    });

    it("reports nothing when the constraint has the declared actions", async () => {
      const diff = await diffOf("mysql", Pet, [myRow("CASCADE", "NO ACTION")]);

      expect(diff.alterForeignKeys).toEqual([]);
    });
  });

  it("refuses a hand-built drop on SQLite, which cannot drop a constraint", () => {
    const diff = createSchemaDiffResult({
      dropForeignKeys: [
        {
          tableName: "sdfa_pet",
          constraintName: "fk_x",
          columns: ["owner_id"],
          referencedTable: "sdfa_person",
          replacedBy: fkName(Pet, "postgres"),
          definition: "FOREIGN KEY (owner_id) REFERENCES sdfa_person(id)",
          entity: Pet,
        },
      ],
    });

    expect(() => new SchemaDiffMigrationGenerator().dryRun(diff, "sqlite")).toThrow(
      /Cannot drop foreign key constraint "fk_x" from the existing SQLite table "sdfa_pet"/,
    );
  });

  it("refuses a hand-built change on SQLite, which cannot alter a constraint", () => {
    const diff = createSchemaDiffResult({
      alterForeignKeys: [
        {
          tableName: "sdfa_pet",
          constraintName: "fk_x",
          current: { onDelete: "NO ACTION", onUpdate: "NO ACTION" },
          definition: "FOREIGN KEY (owner_id) REFERENCES sdfa_owner(id)",
          entity: Pet,
        },
      ],
    });

    expect(() => new SchemaDiffMigrationGenerator().dryRun(diff, "sqlite")).toThrow(
      /Cannot change foreign key constraint "fk_x" on the existing SQLite table "sdfa_pet"/,
    );
  });
});
