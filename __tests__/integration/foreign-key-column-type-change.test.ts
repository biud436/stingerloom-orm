/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Changing the type of a column that a foreign key uses, against real
 * servers, with `synchronize: true` and with a migration that
 * `migrate:generate` writes.
 *
 * MySQL and MariaDB refuse to change either side of a constraint (errors 1832
 * and 1833), so an `int` key that became a `bigint` stayed an `int` on every
 * boot, and the generated migration failed.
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
  ManyToMany,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../src";
import type { ColumnOption } from "../../src/decorators/Column";
import { DatabaseClient } from "../../src/DatabaseClient";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { Logger } from "../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];
const PARENT = "fkt_parent";
const CHILD = "fkt_child";
const GRANDCHILD = "fkt_grandchild";
const POST = "fkt_post";
const TAG = "fkt_tag";
const POST_TAG = "fkt_post_tag";
const TABLES = [GRANDCHILD, CHILD, PARENT, POST_TAG, POST, TAG];

describe.each(drivers)(
  "[Integration][$label] the type of a column that a foreign key uses",
  ({ type, options }: TestDriverConfig) => {
    let dir: string;
    const mysql = type === "mysql";

    async function connected<R>(
      synchronize: any,
      entities: () => any[],
      use: (em: any) => Promise<R>,
    ): Promise<R> {
      const conn = await createTestConnection(
        { ...options, synchronize, logging: false },
        () => ({ entities: entities() }),
      ).catch(async (error) => {
        // A boot that fails has no cleanup() to give.
        await DatabaseClient.getInstance().close();
        throw error;
      });
      try {
        return await use(conn.em);
      } finally {
        await conn.cleanup();
      }
    }

    const run = (...statements: string[]) =>
      connected(false, () => [], async (em) => {
        let result: any;
        for (const statement of statements) result = await em.query(statement);
        return result;
      });

    /** Boots the entities and returns the warnings and errors about the tables. */
    const boot = async (synchronize: any, entities: () => any[]): Promise<string[]> => {
      const lines: string[] = [];
      Logger.reset();
      Logger.setOutput((line) => lines.push(line));
      try {
        await connected(synchronize, entities, async () => undefined);
      } finally {
        Logger.reset();
      }
      return lines.filter((line) => /fkt_/.test(line) && !/Would register/.test(line));
    };

    const generate = async (entities: () => any[]): Promise<{ up: string[]; down: string[] }> => {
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
        return ((await cli.execute("migrate:generate")) as any).sql;
      } finally {
        await cli.close();
      }
    };

    const typeOf = async (table: string, column: string): Promise<string> => {
      const [row] = await run(
        `SELECT data_type AS t, column_name AS c FROM information_schema.columns WHERE table_name = '${table}' AND column_name = '${column}' AND table_schema = ${mysql ? "DATABASE()" : "'public'"}`,
      );
      return row.t;
    };

    const foreignKeys = async (): Promise<string[]> => {
      const rows = await run(
        `SELECT constraint_name AS name, delete_rule AS on_delete FROM information_schema.referential_constraints WHERE constraint_schema = ${mysql ? "DATABASE()" : "'public'"} ORDER BY constraint_name`,
      );
      return rows
        .filter((row: any) => /fkt_/.test(row.name))
        .map((row: any) => `${row.name} ${row.on_delete}`);
    };

    const refused = (work: Promise<unknown>) =>
      work.then(
        () => false,
        () => true,
      );

    const clear = () => run(...TABLES.map((table) => `DROP TABLE IF EXISTS ${table}`));

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-fkt-"));
      await clear();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await clear();
    }, 30000);

    /** A parent, a child that references it and itself, and a child of that. */
    const family = (idType: "int" | "bigint") => () => {
      class Parent {
        id!: number;
        name!: string;
      }
      PrimaryGeneratedColumn({ type: idType } as any)(Parent.prototype, "id");
      Column({ type: "varchar", length: 20 })(Parent.prototype, "name");
      Entity({ name: PARENT })(Parent);

      class Child {
        id!: number;
        parent!: Parent;
        previous!: Child | null;
      }
      PrimaryGeneratedColumn({ type: idType } as any)(Child.prototype, "id");
      ManyToOne(() => Parent, (p: any) => p.id, { onDelete: "CASCADE" })(Child.prototype, "parent");
      RelationColumn({ name: "parent_id" })(Child.prototype, "parent");
      ManyToOne(() => Child, (c: any) => c.id, { onDelete: "SET NULL" })(Child.prototype, "previous");
      RelationColumn({ name: "previous_id" })(Child.prototype, "previous");
      Entity({ name: CHILD })(Child);

      class Grandchild {
        id!: number;
        child!: Child;
      }
      PrimaryColumn({ type: "int" })(Grandchild.prototype, "id");
      ManyToOne(() => Child, (c: any) => c.id)(Grandchild.prototype, "child");
      RelationColumn({ name: "child_id" })(Grandchild.prototype, "child");
      Entity({ name: GRANDCHILD })(Grandchild);
      return [Parent, Child, Grandchild];
    };

    const KEY_COLUMNS = [
      [PARENT, "id"],
      [CHILD, "id"],
      [CHILD, "parent_id"],
      [CHILD, "previous_id"],
      [GRANDCHILD, "child_id"],
    ] as const;
    const keyTypes = async () => {
      const types = new Set<string>();
      // One at a time: each has a connection of its own.
      for (const [table, column] of KEY_COLUMNS) types.add(await typeOf(table, column));
      return [...types];
    };

    const fill = () =>
      run(
        `INSERT INTO ${PARENT} (name) VALUES ('p')`,
        `INSERT INTO ${CHILD} (parent_id) VALUES (1)`,
        `INSERT INTO ${CHILD} (parent_id, previous_id) VALUES (1, 1)`,
        `INSERT INTO ${GRANDCHILD} (id, child_id) VALUES (1, 2)`,
      );

    it("changes the key and every column that references it with synchronize", async () => {
      await boot(true, family("int"));
      const before = await foreignKeys();
      expect(before).toHaveLength(3);
      await fill();

      expect((await boot(true, family("bigint"))).filter((line) => /Failed/.test(line))).toEqual([]);
      expect(await keyTypes()).toEqual(["bigint"]);
      expect(await foreignKeys()).toEqual(before);
      // The keys go on, and the constraints hold.
      const big = "5000000000";
      await run(
        `INSERT INTO ${PARENT} (name) VALUES ('q')`,
        `INSERT INTO ${PARENT} (id, name) VALUES (${big}, 'r')`,
        `INSERT INTO ${CHILD} (parent_id) VALUES (${big})`,
      );
      expect(await refused(run(`INSERT INTO ${CHILD} (parent_id) VALUES (77)`))).toBe(true);
      await run(`DELETE FROM ${PARENT} WHERE id = ${big}`);
      const rows = await run(`SELECT id, parent_id, previous_id FROM ${CHILD} ORDER BY id`);
      expect(rows.map((r: any) => [r.id, r.parent_id, r.previous_id].map((v) => v && Number(v)))).toEqual([
        [1, 1, null],
        [2, 1, 1],
      ]);
      // Nothing is left to do.
      expect(await boot("dry-run", family("bigint"))).toEqual([]);
    }, 60000);

    it("changes them with a generated migration, and back", async () => {
      await boot(true, family("int"));
      const before = await foreignKeys();
      await fill();

      const { up, down } = await generate(family("bigint"));
      await run(...up);
      expect(await keyTypes()).toEqual(["bigint"]);
      expect(await foreignKeys()).toEqual(before);
      await run(`INSERT INTO ${PARENT} (name) VALUES ('q')`);

      await run(...down);
      expect(await keyTypes()).toEqual([mysql ? "int" : "integer"]);
      expect(await foreignKeys()).toEqual(before);
      await run(`INSERT INTO ${PARENT} (name) VALUES ('s')`);
    }, 60000);

    it("creates a table that references the key once the key has its type", async () => {
      await boot(true, () => family("int")().slice(0, 2));
      const { up, down } = await generate(family("bigint"));
      await run(...up);
      expect(await keyTypes()).toEqual(["bigint"]);
      expect(await foreignKeys()).toHaveLength(3);
      await run(...down);
      expect(await typeOf(PARENT, "id")).toBe(mysql ? "int" : "integer");
      expect(await foreignKeys()).toHaveLength(2);
    }, 60000);

    /** Two entities that a join table links, in `schema` when given. */
    const linked = (key: ColumnOption, joinTableEntity?: ColumnOption, schema?: string) => () => {
      class Tag {
        id!: unknown;
      }
      PrimaryColumn(key)(Tag.prototype, "id");
      Entity({ name: TAG, schema })(Tag);
      class Post {
        id!: unknown;
        tags!: Tag[];
      }
      PrimaryColumn(key)(Post.prototype, "id");
      ManyToMany(() => Tag, {
        joinTable: { name: POST_TAG, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
      })(Post.prototype, "tags");
      Entity({ name: POST, schema })(Post);
      if (!joinTableEntity) return [Tag, Post];
      class PostTag {
        postId!: unknown;
        tagId!: unknown;
      }
      PrimaryColumn({ ...joinTableEntity, name: "post_id" })(PostTag.prototype, "postId");
      PrimaryColumn({ ...joinTableEntity, name: "tag_id" })(PostTag.prototype, "tagId");
      Entity({ name: POST_TAG, schema })(PostTag);
      return [Tag, Post, PostTag];
    };
    const linkTypes = async () => [
      await typeOf(POST_TAG, "post_id"),
      await typeOf(POST_TAG, "tag_id"),
    ];

    it("changes the columns of a join table with the keys it references", async () => {
      await boot(true, linked({ type: "int" }));
      const before = await foreignKeys();
      expect(before).toHaveLength(2);
      await run(
        `INSERT INTO ${POST} (id) VALUES (1)`,
        `INSERT INTO ${TAG} (id) VALUES (1)`,
        `INSERT INTO ${POST_TAG} (post_id, tag_id) VALUES (1, 1)`,
      );

      expect((await boot(true, linked({ type: "bigint" }))).filter((line) => /Failed/.test(line))).toEqual([]);
      expect(await linkTypes()).toEqual(["bigint", "bigint"]);
      expect(await foreignKeys()).toEqual(before);
      await run(
        `INSERT INTO ${POST} (id) VALUES (5000000000)`,
        `INSERT INTO ${POST_TAG} (post_id, tag_id) VALUES (5000000000, 1)`,
      );
      expect(await refused(run(`INSERT INTO ${POST_TAG} (post_id, tag_id) VALUES (77, 1)`))).toBe(true);
      expect(await run(`SELECT * FROM ${POST_TAG}`)).toHaveLength(2);
      expect(await boot("dry-run", linked({ type: "bigint" }))).toEqual([]);
    }, 60000);

    it("changes a join table with a generated migration, and back", async () => {
      await boot(true, linked({ type: "varchar", length: 10 }));
      const before = await foreignKeys();
      const lengths = async () =>
        (
          await run(
            `SELECT column_name AS c, character_maximum_length AS n FROM information_schema.columns WHERE table_name = '${POST_TAG}' AND table_schema = ${mysql ? "DATABASE()" : "'public'"} ORDER BY column_name`,
          )
        ).map((row: any) => Number(row.n));
      const { up, down } = await generate(linked({ type: "varchar", length: 30 }));
      await run(...up);
      expect(await lengths()).toEqual([30, 30]);
      expect(await foreignKeys()).toEqual(before);
      await run(...down);
      expect(await lengths()).toEqual([10, 10]);
      expect(await foreignKeys()).toEqual(before);
    }, 60000);

    it.each<ColumnOption>([
      { type: "int" },
      { type: "bigint" },
      { type: "uuid" },
      { type: "char", length: 26 },
      { type: "varchar", length: 40 },
    ])("finds nothing to change in a join table it created with a $type key", async (key) => {
      await boot(true, linked(key));
      expect(await boot("dry-run", linked(key))).toEqual([]);
      const { up } = await generate(linked(key));
      expect(up ?? []).toEqual([]);
    }, 60000);

    /** The tables of `linked()` by hand, with a constraint on both columns. */
    const linkTables = (key: string, postId: string, tagId: string) =>
      run(
        `CREATE TABLE ${POST} (id ${key} PRIMARY KEY)`,
        `CREATE TABLE ${TAG} (id ${key} PRIMARY KEY)`,
        `CREATE TABLE ${POST_TAG} (post_id ${postId} NOT NULL REFERENCES ${POST} (id), tag_id ${tagId} NULL REFERENCES ${TAG} (id))`,
      );

    it.each<[string, ColumnOption, string, string]>([
      ["varchar(36)", { type: "varchar", length: 36 }, "varchar(255)", mysql ? "varchar(60)" : "text"],
      ["char(26)", { type: "char", length: 26 }, "char(40)", "varchar(60)"],
      ...(mysql
        ? []
        : ([["int", { type: "int" }, "bigint", "bigint"]] as Array<[string, ColumnOption, string, string]>)),
    ])("leaves join columns wider than a %s key", async (key, option, postId, tagId) => {
      await linkTables(key, postId, tagId);
      const lines = await boot({ mode: true, failOnDestructiveChange: true }, linked(option));
      expect(lines.filter((line) => /Alter/.test(line))).toEqual([]);
    }, 60000);

    it("changes only the join column that cannot hold a longer key", async () => {
      await linkTables("varchar(36)", "varchar(255)", mysql ? "varchar(60)" : "text");
      const changed = (await boot("dry-run", linked({ type: "varchar", length: 100 })))
        .filter((line) => new RegExp(`ALTER TABLE .${POST_TAG}`).test(line))
        .flatMap((line) => /(?:MODIFY|ALTER) COLUMN .(\w+)/.exec(line)?.[1] ?? []);
      expect(changed).toEqual(mysql ? ["tag_id"] : []);
    }, 60000);

    it("leaves a join table that is an entity's too to that entity", async () => {
      await boot(true, linked({ type: "varchar", length: 10 }, { type: "varchar", length: 20 }));
      expect(
        await boot("dry-run", linked({ type: "varchar", length: 10 }, { type: "varchar", length: 20 })),
      ).toEqual([]);
    }, 60000);

    if (!mysql) {
      it("corrects a join table that an earlier key change left behind", async () => {
        await boot(true, linked({ type: "int" }));
        await run(
          `ALTER TABLE ${POST} ALTER COLUMN id TYPE bigint`,
          `ALTER TABLE ${TAG} ALTER COLUMN id TYPE bigint`,
        );
        await boot("safe", linked({ type: "bigint" }));
        expect(await linkTypes()).toEqual(["integer", "integer"]);
        await boot(true, linked({ type: "bigint" }));
        expect(await linkTypes()).toEqual(["bigint", "bigint"]);
      }, 60000);

      it("changes a join table in the schema of its owner", async () => {
        const schema = "fkt_other";
        const types = async () =>
          (
            await run(
              `SELECT data_type AS t FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${POST_TAG}'`,
            )
          ).map((row: any) => row.t);
        await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `CREATE SCHEMA ${schema}`);
        try {
          await boot(true, linked({ type: "int" }, undefined, schema));
          expect(await types()).toEqual(["integer", "integer"]);
          const { up, down } = await generate(linked({ type: "bigint" }, undefined, schema));
          await run(...up);
          expect(await types()).toEqual(["bigint", "bigint"]);
          await run(...down);
          await boot(true, linked({ type: "bigint" }, undefined, schema));
          expect(await types()).toEqual(["bigint", "bigint"]);
        } finally {
          await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        }
      }, 60000);
    }

    /** Entities over a table of each kind, whose columns the test creates. */
    const columnsOnly = (parent: ColumnOption, child: ColumnOption) => () => {
      class Parent {
        id!: number;
      }
      PrimaryColumn({ type: "int" })(Parent.prototype, "id");
      Column(parent)(Parent.prototype, "code");
      Entity({ name: PARENT })(Parent);
      class Child {
        id!: number;
      }
      PrimaryColumn({ type: "int" })(Child.prototype, "id");
      Column({ nullable: true, ...child })(Child.prototype, "code");
      Entity({ name: CHILD })(Child);
      return [Parent, Child];
    };
    const joined = (codeType: string, value: string) =>
      run(
        `CREATE TABLE ${PARENT} (id int PRIMARY KEY, code ${codeType} NOT NULL, CONSTRAINT fkt_code UNIQUE (code))`,
        `CREATE TABLE ${CHILD} (id int PRIMARY KEY, code ${codeType} NULL, CONSTRAINT fk_fkt_code FOREIGN KEY (code) REFERENCES ${PARENT} (code) ON DELETE CASCADE)`,
        `INSERT INTO ${PARENT} (id, code) VALUES (1, ${value})`,
        `INSERT INTO ${CHILD} (id, code) VALUES (1, ${value})`,
      );

    it("makes one side of a string key longer", async () => {
      await joined("varchar(10)", "'a'");
      const lines = await boot(
        true,
        columnsOnly({ type: "varchar", length: 40 }, { type: "varchar", length: 10 }),
      );
      expect(lines.filter((line) => /Failed/.test(line))).toEqual([]);
      await run(`INSERT INTO ${PARENT} (id, code) VALUES (2, '${"x".repeat(40)}')`);
      expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
    }, 60000);

    if (mysql) {
      it("leaves the constraint on when only one side changes type", async () => {
        await joined("int", "1");
        const lines = await boot(true, columnsOnly({ type: "bigint" }, { type: "int" }));
        expect(lines.join("\n")).toContain(`Failed to alter column ${PARENT}.code`);
        expect(await typeOf(PARENT, "code")).toBe("int");
        expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
      }, 60000);

      it("puts the columns and the constraint back when a change fails", async () => {
        await joined("int", "1");
        await run(`INSERT INTO ${CHILD} (id, code) VALUES (2, NULL)`);
        // The parent changes; the child cannot, since it holds a NULL.
        const lines = await boot(
          true,
          columnsOnly({ type: "bigint" }, { type: "bigint", nullable: false }),
        );
        expect(lines.join("\n")).toContain(`Failed to alter column ${CHILD}.code`);
        expect(lines.join("\n")).not.toContain("by hand");
        expect(await typeOf(PARENT, "code")).toBe("int");
        expect(await typeOf(CHILD, "code")).toBe("int");
        expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
      }, 60000);

      it("puts back a constraint that some rows break", async () => {
        await joined("bigint", "1");
        // Does not fit an int; only the child fails, after the parent changed.
        await run(
          `ALTER TABLE ${CHILD} DROP FOREIGN KEY fk_fkt_code`,
          `INSERT INTO ${CHILD} (id, code) VALUES (2, 5000000000)`,
        );
        await connected(false, () => [], async (em) => {
          await em.transaction(async (tx: any) => {
            await tx.query("SET SESSION foreign_key_checks = 0");
            await tx.query(
              `ALTER TABLE ${CHILD} ADD CONSTRAINT fk_fkt_code FOREIGN KEY (code) REFERENCES ${PARENT} (code) ON DELETE CASCADE`,
            );
            await tx.query("SET SESSION foreign_key_checks = 1");
          });
        });
        const lines = await boot(true, columnsOnly({ type: "int" }, { type: "int" }));
        const text = lines.join("\n");
        expect(text).toContain(`Failed to alter column ${CHILD}.code`);
        expect(await typeOf(PARENT, "code")).toBe("bigint");
        expect(await typeOf(CHILD, "code")).toBe("bigint");
        expect(text).not.toContain("by hand");
        expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
        // The session that put it back checks foreign keys again.
        expect(await refused(run(`INSERT INTO ${CHILD} (id, code) VALUES (3, 3)`))).toBe(true);
      }, 60000);

      it("puts the default back after a change to another kind of type", async () => {
        await joined("int", "1");
        await run(
          `ALTER TABLE ${CHILD} ALTER COLUMN code SET DEFAULT 1`,
          `INSERT INTO ${CHILD} (id, code) VALUES (2, NULL)`,
        );
        const lines = await boot(
          true,
          columnsOnly(
            { type: "varchar", length: 20 },
            { type: "varchar", length: 20, nullable: false },
          ),
        );
        expect(lines.join("\n")).toContain("Failed to alter column");
        await run(`INSERT INTO ${CHILD} (id) VALUES (3)`);
        const [row] = await run(`SELECT code FROM ${CHILD} WHERE id = 3`);
        expect(row.code).toBe(1);
        expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
      }, 60000);

      it("refuses a narrowing change before it drops the constraint", async () => {
        await joined("bigint", "1");
        const work = boot(
          { mode: true, failOnDestructiveChange: true },
          columnsOnly({ type: "varchar", length: 5 }, { type: "varchar", length: 5 }),
        );
        await refused(work);
        expect(await foreignKeys()).toEqual(["fk_fkt_code CASCADE"]);
      }, 60000);

      it("logs every statement in dry-run mode", async () => {
        await joined("int", "1");
        const lines = await boot("dry-run", columnsOnly({ type: "bigint" }, { type: "bigint" }));
        expect(lines.map((line) => line.replace(/^.*\[dry-run\] /, "").replace(/ COLUMN.*| CONSTRAINT.*/, ""))).toEqual([
          "ALTER TABLE `fkt_child` DROP FOREIGN KEY `fk_fkt_code`",
          "ALTER TABLE `fkt_parent` MODIFY",
          "ALTER TABLE `fkt_child` MODIFY",
          "ALTER TABLE `fkt_child` ADD",
        ]);
        expect(await typeOf(CHILD, "code")).toBe("int");
      }, 60000);
    }
  },
);

if (drivers.length === 0) {
  it.skip("runs with INTEGRATION_TEST=true", () => undefined);
}
