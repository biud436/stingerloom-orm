/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` recreates a SQLite table for the changes SQLite cannot
 * make with ALTER TABLE: a column's type, nullability or default, and a
 * foreign key added to an existing table or given other actions.
 *
 * The generated file is loaded and run through the migration runner, the way
 * `migrate:run` runs it. SQLite turns foreign keys off only outside a
 * transaction, so the migration opens its own: a rebuild with them on would
 * run the ON DELETE actions of the tables that reference the old table, and
 * a CASCADE would delete their rows.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import * as orm from "../../../src";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { Migration } from "../../../src/migration/Migration";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "../helpers/test-connection";

/** The owner's name column, nullable in `v2`. */
function entities(version: 1 | 2) {
  return (): any[] => {
    @Entity({ name: "mgtr_owner" })
    class Owner {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "varchar", length: 20, nullable: version === 2 })
      name!: string;
    }

    @Entity({ name: "mgtr_pet" })
    class Pet {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "varchar", length: version === 1 ? 20 : 40, default: version === 1 ? "cat" : "dog" })
      kind!: string;
      @ManyToOne(() => Owner, () => undefined, version === 1 ? {} : { onDelete: "CASCADE" })
      @RelationColumn({ name: "owner_id" })
      owner!: Owner;
    }

    return [Owner, Pet];
  };
}

describe("[Integration] SQLite: migrate:generate recreates a table for changes ALTER TABLE cannot make", () => {
  let dir: string;
  let options: any;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgtr-"));
    options = { type: "sqlite", database: path.join(dir, "db.sqlite"), logging: false };
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetMetadata();
  });

  async function synchronize(declared: () => any[]): Promise<void> {
    resetMetadata();
    const booted = await createTestConnection(
      { ...options, synchronize: { mode: true, continueOnError: false } },
      () => ({ entities: declared() }),
    );
    await booted.cleanup();
  }

  async function sql<T = any>(...statements: string[]): Promise<T> {
    resetMetadata();
    const conn = await createTestConnection({ ...options, synchronize: false }, () => ({
      entities: [],
    }));
    try {
      let last: any;
      for (const statement of statements) last = await conn.em.query(statement);
      return last;
    } finally {
      await conn.cleanup();
    }
  }

  async function cli<T>(declared: () => any[], migrations: Migration[], work: (cli: MigrationCli) => Promise<T>): Promise<T> {
    resetMetadata();
    const runner = new MigrationCli(migrations, {
      ...options,
      entities: declared(),
      synchronize: false,
    } as any);
    await runner.connect();
    runner.setGenerateOptions({ outputDir: path.join(dir, "migrations") });
    try {
      return await work(runner);
    } finally {
      await runner.close();
    }
  }

  /** Generates a migration for `declared` and loads the file it wrote. */
  async function generate(declared: () => any[]): Promise<{ up: string[]; migration?: Migration }> {
    const result = await cli(declared, [], (runner) => runner.execute("migrate:generate") as Promise<any>);
    return {
      up: result.sql.up,
      ...(result.filePath ? { migration: load(result.filePath) } : {}),
    };
  }

  /** The generated file, compiled and instantiated against the source tree. */
  function load(filePath: string): Migration {
    const { outputText } = ts.transpileModule(fs.readFileSync(filePath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const module = { exports: {} as Record<string, new () => Migration> };
    const requireOrm = (id: string) => {
      if (id === "@stingerloom/orm") return orm;
      throw new Error(`Unexpected import "${id}" in the generated migration`);
    };
    new Function("require", "module", "exports", outputText)(requireOrm, module, module.exports);
    const [MigrationClass] = Object.values(module.exports);
    return new MigrationClass();
  }

  async function migrate(
    declared: () => any[],
    migration: Migration,
    command: "migrate:run" | "migrate:rollback",
  ): Promise<{ success: boolean; error?: string }> {
    const [result] = (await cli(declared, [migration], (runner) => runner.execute(command))) as any[];
    return result;
  }

  /** The schema objects, as SQLite stores their statements. */
  async function schema(): Promise<string[]> {
    const rows = await sql<Array<{ type: string; name: string; sql: string | null }>>(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> '__migrations' ORDER BY type, name",
    );
    return rows.map((row) => `${row.type} ${row.name}: ${row.sql}`);
  }

  it("recreates a referenced table and its children with their rows, hand-made objects and sequence, and down() puts them back", async () => {
    await synchronize(entities(1));
    await sql(
      `ALTER TABLE "mgtr_pet" ADD COLUMN "note" TEXT NOT NULL DEFAULT 'none'`,
      `CREATE INDEX "ix_mgtr_pet_note" ON "mgtr_pet" ("note")`,
      `CREATE TRIGGER "tr_mgtr_pet_note" AFTER UPDATE OF "kind" ON "mgtr_pet" BEGIN UPDATE "mgtr_pet" SET "note" = 'kind changed' WHERE "id" = NEW."id"; END`,
      `CREATE VIEW "v_mgtr_pet" AS SELECT "id", "kind", "note" FROM "mgtr_pet"`,
      `INSERT INTO "mgtr_owner" ("name") VALUES ('ann'), ('bob')`,
      `INSERT INTO "mgtr_pet" ("kind", "owner_id", "note") VALUES ('cat', 1, 'first'), ('owl', 2, 'second'), ('rat', 2, 'gone')`,
      `DELETE FROM "mgtr_pet" WHERE "id" = 3`,
    );
    const before = await schema();

    const { migration } = await generate(entities(2));
    expect(migration?.transaction).toBe(false);
    expect(await migrate(entities(2), migration!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );

    // The rows stayed, although the new constraint cascades: foreign keys were off.
    expect(
      await sql(`SELECT "id", "kind", "owner_id", "note" FROM "mgtr_pet" ORDER BY "id"`),
    ).toEqual([
      { id: 1, kind: "cat", owner_id: 1, note: "first" },
      { id: 2, kind: "owl", owner_id: 2, note: "second" },
    ]);
    expect(await sql(`PRAGMA foreign_key_list("mgtr_pet")`)).toEqual([
      expect.objectContaining({ table: "mgtr_owner", from: "owner_id", on_delete: "CASCADE" }),
    ]);
    expect(await sql(`SELECT "notnull" FROM pragma_table_info('mgtr_owner') WHERE "name" = 'name'`)).toEqual([
      { notnull: 0 },
    ]);
    expect(await sql(`SELECT "dflt_value" FROM pragma_table_info('mgtr_pet') WHERE "name" = 'kind'`)).toEqual([
      { dflt_value: "'dog'" },
    ]);
    // Hand-made objects came along, and the sequence did not hand out id 3 again.
    expect(await sql(`SELECT COUNT(*) AS n FROM "v_mgtr_pet"`)).toEqual([{ n: 2 }]);
    expect((await schema()).filter((line) => /ix_mgtr_pet_note|tr_mgtr_pet_note/.test(line))).toHaveLength(2);
    await sql(`INSERT INTO "mgtr_pet" ("kind", "owner_id") VALUES ('emu', 1)`);
    expect(await sql(`SELECT MAX("id") AS id FROM "mgtr_pet"`)).toEqual([{ id: 4 }]);
    await sql(`DELETE FROM "mgtr_pet" WHERE "id" = 4`);

    expect((await generate(entities(2))).up).toEqual([]);

    expect(await migrate(entities(2), migration!, "migrate:rollback")).toEqual(
      expect.objectContaining({ success: true }),
    );
    expect(await schema()).toEqual(before);
    expect(await sql(`SELECT "id", "note" FROM "mgtr_pet" ORDER BY "id"`)).toEqual([
      { id: 1, note: "first" },
      { id: 2, note: "second" },
    ]);
    expect((await generate(entities(1))).up).toEqual([]);
  }, 60000);

  it("makes the deletes cascade once the migration ran", async () => {
    await synchronize(entities(1));
    await sql(
      `INSERT INTO "mgtr_owner" ("name") VALUES ('ann')`,
      `INSERT INTO "mgtr_pet" ("owner_id") VALUES (1)`,
    );
    await expect(sql(`DELETE FROM "mgtr_owner"`)).rejects.toThrow(/FOREIGN KEY/);

    const { migration } = await generate(entities(2));
    await migrate(entities(2), migration!, "migrate:run");
    await sql(`DELETE FROM "mgtr_owner"`);

    expect(await sql(`SELECT COUNT(*) AS n FROM "mgtr_pet"`)).toEqual([{ n: 0 }]);
  }, 60000);

  it("adds the constraint of a relation added to an existing table", async () => {
    const plain = () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "mgtr_pet" })
      class Pet {
        @PrimaryGeneratedColumn() id!: number;
      }
      return [Owner, Pet];
    };
    const related = () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "mgtr_pet" })
      class Pet {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Owner, () => undefined, { onDelete: "SET NULL" })
        @RelationColumn({ name: "owner_id" })
        owner!: Owner | null;
      }
      return [Owner, Pet];
    };
    await synchronize(plain);
    await sql(`INSERT INTO "mgtr_pet" DEFAULT VALUES`);

    const { migration } = await generate(related);
    await migrate(related, migration!, "migrate:run");

    expect(await sql(`PRAGMA foreign_key_list("mgtr_pet")`)).toEqual([
      expect.objectContaining({ table: "mgtr_owner", from: "owner_id", on_delete: "SET NULL" }),
    ]);
    expect(await sql(`SELECT COUNT(*) AS n FROM "mgtr_pet"`)).toEqual([{ n: 1 }]);
    expect((await generate(related)).up).toEqual([]);

    await migrate(related, migration!, "migrate:rollback");
    expect(
      (await sql<Array<{ name: string }>>(`PRAGMA table_info("mgtr_pet")`)).map((c) => c.name),
    ).toEqual(["id"]);
  }, 60000);

  it("copies a renamed column of a recreated table, and puts a hand-made index on it under its new name", async () => {
    const named = (version: 1 | 2) => () => {
      if (version === 1) {
        @Entity({ name: "mgtr_pet" })
        class Pet {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) nick!: string;
          @Column({ type: "varchar", length: 20, default: "cat" }) kind!: string;
        }
        return [Pet];
      }
      @Entity({ name: "mgtr_pet" })
      class Pet {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20, renamedFrom: "nick" }) name!: string;
        @Column({ type: "varchar", length: 20, default: "dog" }) kind!: string;
      }
      return [Pet];
    };
    await synchronize(named(1));
    await sql(
      `CREATE UNIQUE INDEX "ux_mgtr_pet_nick" ON "mgtr_pet" ("nick")`,
      `INSERT INTO "mgtr_pet" ("nick") VALUES ('rex')`,
    );

    const { up, migration } = await generate(named(2));
    expect(up).toContain(`DROP TABLE "mgtr_pet"`);
    expect(await migrate(named(2), migration!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );

    expect(await sql(`SELECT "name" FROM "mgtr_pet"`)).toEqual([{ name: "rex" }]);
    expect(await sql(`PRAGMA index_info("ux_mgtr_pet_nick")`)).toEqual([
      expect.objectContaining({ name: "name" }),
    ]);
    await expect(sql(`INSERT INTO "mgtr_pet" ("name") VALUES ('rex')`)).rejects.toThrow(/UNIQUE/);

    await migrate(named(2), migration!, "migrate:rollback");
    expect(await sql(`SELECT "nick" FROM "mgtr_pet"`)).toEqual([{ nick: "rex" }]);
  }, 60000);

  it("recreates a table whose relation column was renamed, with its key on the new name", async () => {
    const joined = (joinColumn: string) => () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "mgtr_pet" })
      class Pet {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
        @RelationColumn({ name: joinColumn })
        owner!: Owner | null;
      }
      return [Owner, Pet];
    };
    await synchronize(() => joined("owner_id")().slice(0, 1));
    await sql(
      `CREATE TABLE "mgtr_pet" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, ` +
        `"owner_id" INTEGER NULL REFERENCES "mgtr_owner" ("id") ON DELETE CASCADE, UNIQUE ("owner_id"))`,
      `INSERT INTO "mgtr_owner" DEFAULT VALUES`,
      `INSERT INTO "mgtr_pet" ("owner_id") VALUES (1)`,
    );
    const before = await schema();

    const { migration } = await generate(joined("ownerId"));
    expect(await migrate(joined("ownerId"), migration!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );

    expect(await sql(`SELECT "ownerId" FROM "mgtr_pet"`)).toEqual([{ ownerId: 1 }]);
    expect(await sql(`PRAGMA foreign_key_list("mgtr_pet")`)).toEqual([
      expect.objectContaining({ table: "mgtr_owner", from: "ownerId", on_delete: "CASCADE" }),
    ]);
    await expect(sql(`INSERT INTO "mgtr_pet" ("ownerId") VALUES (1)`)).rejects.toThrow(/UNIQUE/);
    expect((await generate(joined("ownerId"))).up).toEqual([]);

    await migrate(joined("ownerId"), migration!, "migrate:rollback");
    expect(await sql(`SELECT "owner_id" FROM "mgtr_pet"`)).toEqual([{ owner_id: 1 }]);
    expect(await schema()).toEqual(before);
  }, 60000);

  it("keeps the UNIQUE constraint and foreign key of a hand-written table the entity does not declare", async () => {
    const tagged = (label: string) => () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "mgtr_tag" })
      class Tag {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20, default: label }) label!: string;
      }
      return [Owner, Tag];
    };
    await synchronize(() => tagged("a")().slice(0, 1));
    await sql(
      `CREATE TABLE "mgtr_tag" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "label" TEXT(20) NOT NULL DEFAULT 'a', ` +
        `"owner_ref" INTEGER NULL REFERENCES "mgtr_owner" ("id") ON DELETE SET NULL, UNIQUE ("label", "owner_ref"))`,
      `INSERT INTO "mgtr_owner" DEFAULT VALUES`,
      `INSERT INTO "mgtr_tag" ("label", "owner_ref") VALUES ('x', 1)`,
    );
    const before = await schema();

    const { migration } = await generate(tagged("b"));
    expect(await migrate(tagged("b"), migration!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );

    expect(await sql(`SELECT "dflt_value" FROM pragma_table_info('mgtr_tag') WHERE "name" = 'label'`)).toEqual([
      { dflt_value: "'b'" },
    ]);
    expect(await sql(`SELECT "label", "owner_ref" FROM "mgtr_tag"`)).toEqual([{ label: "x", owner_ref: 1 }]);
    expect(await sql(`PRAGMA foreign_key_list("mgtr_tag")`)).toEqual([
      expect.objectContaining({ table: "mgtr_owner", from: "owner_ref", to: "id", on_delete: "SET NULL" }),
    ]);
    await expect(sql(`INSERT INTO "mgtr_tag" ("label", "owner_ref") VALUES ('x', 1)`)).rejects.toThrow(/UNIQUE/);
    expect((await generate(tagged("b"))).up).toEqual([]);

    await migrate(tagged("b"), migration!, "migrate:rollback");
    expect(await schema()).toEqual(before);
  }, 60000);

  it("rolls the whole migration back when a row does not fit the new table", async () => {
    const nullable = (allowed: boolean) => () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20, nullable: allowed })
        name!: string | null;
      }
      return [Owner];
    };
    await synchronize(nullable(true));
    await sql(`INSERT INTO "mgtr_owner" ("name") VALUES (NULL)`);
    const before = await schema();

    const { migration } = await generate(nullable(false));
    const result = await migrate(nullable(false), migration!, "migrate:run");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/NOT NULL constraint failed/);
    // Nothing it ran before the failure is reported as kept: it rolled back.
    expect(result.error).not.toMatch(/CREATE TABLE/);
    expect(await schema()).toEqual(before);
    expect(await sql(`SELECT COUNT(*) AS n FROM "mgtr_owner"`)).toEqual([{ n: 1 }]);
  }, 60000);

  it("replaces the one-column key that a JOINED child with a composite key had", async () => {
    const declared = () => {
      @Entity({ name: "mgtr_animal" })
      @Inheritance({ strategy: "JOINED" })
      class Animal {
        @PrimaryColumn({ type: "int" }) region!: number;
        @PrimaryColumn({ type: "int" }) id!: number;
      }
      @Entity({ name: "mgtr_cat" })
      @DiscriminatorValue("cat")
      class Cat extends Animal {
        @Column({ type: "int" }) lives!: number;
      }
      return [Animal, Cat];
    };
    const oldTable = (action = "") => [
      `DROP TABLE "mgtr_cat"`,
      `CREATE TABLE "mgtr_cat" ("region" INTEGER NOT NULL, "id" INTEGER NOT NULL, "lives" INTEGER NOT NULL, PRIMARY KEY ("region", "id"), FOREIGN KEY ("region") REFERENCES "mgtr_animal" ("region")${action})`,
    ];
    await synchronize(declared);
    await sql(...oldTable());
    const before = await schema();
    const add = [
      `INSERT INTO "mgtr_animal" ("region", "id", "dtype") VALUES (3, 5, 'cat')`,
      `INSERT INTO "mgtr_cat" ("region", "id", "lives") VALUES (3, 5, 9)`,
    ];
    const refused = await sql(add[1]).then(() => "", (error) => String(error.message));
    expect(refused).toMatch(/foreign key mismatch/);

    const { migration } = await generate(declared);
    expect(await migrate(declared, migration!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );

    const keys = await sql<any[]>(`PRAGMA foreign_key_list("mgtr_cat")`);
    expect(keys.map((key) => [key.id, key.from, key.to])).toEqual([
      [0, "region", "region"],
      [0, "id", "id"],
    ]);
    await sql(...add);
    expect((await generate(declared)).up).toEqual([]);

    expect(await migrate(declared, migration!, "migrate:rollback")).toEqual(
      expect.objectContaining({ success: true }),
    );
    expect(await schema()).toEqual(before);

    // A key with an action of its own was written on purpose.
    await sql(
      `CREATE UNIQUE INDEX "ux_mgtr_animal_region" ON "mgtr_animal" ("region")`,
      ...oldTable(" ON DELETE CASCADE"),
    );
    const { migration: second } = await generate(declared);
    expect(await migrate(declared, second!, "migrate:run")).toEqual(
      expect.objectContaining({ success: true }),
    );
    const kept = await sql<any[]>(`PRAGMA foreign_key_list("mgtr_cat")`);
    expect(kept.filter((key) => key.on_delete === "CASCADE").map((key) => key.from)).toEqual(["region"]);
  }, 60000);

  it("finds nothing to write for the defaults and foreign keys a table was created with", async () => {
    const declared = () => {
      @Entity({ name: "mgtr_owner" })
      class Owner {
        @PrimaryGeneratedColumn() id!: number;
      }
      @Entity({ name: "mgtr_pet" })
      class Pet {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20, default: "it's" }) text!: string;
        @Column({ type: "int", default: -1 }) count!: number;
        @Column({ type: "float", default: 1.5 }) ratio!: number;
        @Column({ type: "boolean", default: true }) yes!: boolean;
        @Column({ type: "boolean", default: false }) no!: boolean;
        @Column({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) at!: Date;
        @Column({ type: "varchar", length: 20, nullable: true, default: null }) none!: string | null;
        @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE", onUpdate: "SET NULL" })
        @RelationColumn({ name: "owner_id" })
        owner!: Owner;
      }
      return [Owner, Pet];
    };
    await synchronize(declared);

    expect(await generate(declared)).toEqual({ up: [] });
  }, 60000);
});
