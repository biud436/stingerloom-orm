/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` adds the indexes and foreign key constraints an entity
 * declares on a table that already exists, against real servers
 * (MySQL/MariaDB + PostgreSQL), the way `synchronize` does on the same table.
 *
 * It used to compare an existing table column by column only: a relation
 * added to an entity became a column without its constraint, and a new
 * `@Index()` / `@UniqueIndex` printed "No schema changes detected". A project
 * that deploys with migrations ran without them.
 *
 * Mirrors __tests__/integration/sqlite/migrate-generate-existing-table-indexes.test.ts,
 * plus the foreign key constraints SQLite cannot add to an existing table and
 * the index kinds SQLite does not have. Every generated statement is applied,
 * up and down.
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
  JsonIndex,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";
import {
  createTestConnection,
  resetMetadata,
  TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

// Dependents first, so the tables can be dropped in this order.
const TABLES = [
  "mgei_d_item",
  "mgei_d_member",
  "mgei_d_doc",
  "mgei_d_team",
  "mgei_d_owner",
  "mgei_d_a_table_name_long_enough_to_push_index_names",
];
const PINNED_SCHEMA = "mgei_d_pinned";

const naming = new DefaultNamingStrategy();
const ITEM_OWNER_FK = naming.foreignKeyName("mgei_d_item", "owner_id", "mgei_d_owner");
const ITEM_MAIN_OWNER_FK = naming.foreignKeyName(
  "mgei_d_item",
  "main_owner_id",
  "mgei_d_owner",
);
const ITEM_INDEXES = [
  "INDEX_mgei_d_item_code",
  "idx_mgei_d_item_code_qty",
  "uq_mgei_d_item_code",
  "uq_mgei_d_item_main_owner_id",
];

/** Owner and Item as first deployed: no index, no relation. */
function v1(): any[] {
  @Entity({ name: "mgei_d_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgei_d_item" })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
  }

  return [Owner, Item];
}

/** Item gained three indexes and two relations. */
function v2(): any[] {
  @Entity({ name: "mgei_d_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgei_d_item" })
  @Index(["code", "qty"])
  @UniqueIndex(["code"])
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "int" }) qty!: number;
    @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
    @OneToOne(() => Owner)
    @RelationColumn({ name: "main_owner_id" })
    mainOwner!: Owner;
  }

  return [Owner, Item];
}

describe.each(drivers)(
  "[Integration][$label] migrate:generate adds indexes and foreign keys to existing tables",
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

    async function dropAll(): Promise<void> {
      const conn = await connect();
      try {
        for (const table of TABLES) {
          await conn.em.query(
            type === "postgres"
              ? `DROP TABLE IF EXISTS ${q(table)} CASCADE`
              : `DROP TABLE IF EXISTS ${q(table)}`,
          );
        }
        if (type === "postgres") {
          await conn.em.query(`DROP SCHEMA IF EXISTS ${q(PINNED_SCHEMA)} CASCADE`);
        }
      } finally {
        await conn.cleanup();
      }
    }

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgei-"));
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
        { ...options, synchronize: true, logging: false },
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

    async function run(statements: string[]): Promise<void> {
      const conn = await connect();
      try {
        for (const statement of statements) await conn.em.query(statement);
      } finally {
        await conn.cleanup();
      }
    }

    const rows = async (conn: TestConnectionResult, statement: string) =>
      (await conn.em.query(statement)) as unknown as any[];

    /** Index names on a table, without the primary key's. */
    async function indexNames(table: string, schema?: string): Promise<string[]> {
      const conn = await connect();
      try {
        const found = await rows(
          conn,
          type === "postgres"
            ? `SELECT indexname AS name FROM pg_indexes WHERE schemaname = ${schema ? `'${schema}'` : "current_schema()"} AND tablename = '${table}' AND indexname <> '${table}_pkey'`
            : `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND INDEX_NAME <> 'PRIMARY'`,
        );
        return found.map((r) => String(r.name)).sort();
      } finally {
        await conn.cleanup();
      }
    }

    /** Foreign key constraints on a table: `name column -> table delete=RULE`. */
    async function foreignKeys(table: string, schema?: string): Promise<string[]> {
      const conn = await connect();
      try {
        const found = await rows(
          conn,
          type === "postgres"
            ? `SELECT tc.constraint_name AS name, kcu.column_name AS c, ccu.table_name AS rt, rc.delete_rule AS del
                 FROM information_schema.table_constraints tc
                 JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
                 JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.table_schema
                 JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema
                WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = ${schema ? `'${schema}'` : "current_schema()"} AND tc.table_name = '${table}'`
            : `SELECT kcu.CONSTRAINT_NAME AS name, kcu.COLUMN_NAME AS c, kcu.REFERENCED_TABLE_NAME AS rt, rc.DELETE_RULE AS del
                 FROM information_schema.KEY_COLUMN_USAGE kcu
                 JOIN information_schema.REFERENTIAL_CONSTRAINTS rc ON rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA
                WHERE kcu.TABLE_SCHEMA = DATABASE() AND kcu.REFERENCED_TABLE_NAME IS NOT NULL AND kcu.TABLE_NAME = '${table}'`,
        );
        return found.map((r) => `${r.name} ${r.c} -> ${r.rt} delete=${r.del}`).sort();
      } finally {
        await conn.cleanup();
      }
    }

    async function columnNames(table: string): Promise<string[]> {
      const conn = await connect();
      try {
        const found = await rows(
          conn,
          type === "postgres"
            ? `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' ORDER BY ordinal_position`
            : `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' ORDER BY ORDINAL_POSITION`,
        );
        return found.map((r) => String(r.name));
      } finally {
        await conn.cleanup();
      }
    }

    /**
     * The declared indexes present on a table. MySQL also keeps an index of
     * its own for each foreign key that no declared index covers, named after
     * the constraint; it comes and goes with the constraint.
     */
    const declared = (names: string[]) =>
      names.filter((name) => !name.startsWith("fk_"));

    const ITEM_FOREIGN_KEYS = [
      `${ITEM_MAIN_OWNER_FK} main_owner_id -> mgei_d_owner delete=NO ACTION`,
      `${ITEM_OWNER_FK} owner_id -> mgei_d_owner delete=CASCADE`,
    ].sort();

    it("writes the indexes, relation columns and constraints the entity adds", async () => {
      await synchronize(v1);

      const { up, filePath } = await generate(v2);

      expect(filePath).not.toBe("");
      expect(up.filter((s) => s.includes("ADD COLUMN"))).toHaveLength(2);
      const t = type === "postgres" ? `"public"."mgei_d_item"` : "`mgei_d_item`";
      const created = up.filter((s) => !s.includes("ADD COLUMN"));
      expect(created.slice(0, 4).map((s) => s.replace(/ IF NOT EXISTS/, ""))).toEqual([
        `CREATE INDEX ${q("INDEX_mgei_d_item_code")} ON ${t} (${q("code")})`,
        `CREATE INDEX ${q("idx_mgei_d_item_code_qty")} ON ${t} (${q("code")}, ${q("qty")})`,
        `CREATE UNIQUE INDEX ${q("uq_mgei_d_item_code")} ON ${t} (${q("code")})`,
        `CREATE UNIQUE INDEX ${q("uq_mgei_d_item_main_owner_id")} ON ${t} (${q("main_owner_id")})`,
      ]);
      expect(created.slice(4).map((s) => s.slice(0, s.indexOf(" FOREIGN KEY")))).toEqual([
        `ALTER TABLE ${t} ADD CONSTRAINT ${q(ITEM_OWNER_FK)}`,
        `ALTER TABLE ${t} ADD CONSTRAINT ${q(ITEM_MAIN_OWNER_FK)}`,
      ]);

      await run(up);

      expect(declared(await indexNames("mgei_d_item"))).toEqual([...ITEM_INDEXES].sort());
      expect(await foreignKeys("mgei_d_item")).toEqual(ITEM_FOREIGN_KEYS);
    }, 60000);

    it("finds nothing more to write once the migration ran", async () => {
      await synchronize(v1);
      await run((await generate(v2)).up);

      const again = await generate(v2);

      expect(again.filePath).toBe("");
    }, 60000);

    it("enforces what it created", async () => {
      await synchronize(v1);
      await run((await generate(v2)).up);

      await run([
        `INSERT INTO ${q("mgei_d_owner")} (${q("id")}) VALUES (1)`,
        `INSERT INTO ${q("mgei_d_item")} (${q("code")}, ${q("qty")}, ${q("owner_id")}) VALUES ('a', 1, 1)`,
      ]);
      await expect(
        run([`INSERT INTO ${q("mgei_d_item")} (${q("code")}, ${q("qty")}) VALUES ('a', 2)`]),
      ).rejects.toThrow();
      await expect(
        run([
          `INSERT INTO ${q("mgei_d_item")} (${q("code")}, ${q("qty")}, ${q("owner_id")}) VALUES ('b', 1, 99)`,
        ]),
      ).rejects.toThrow();
      // ON DELETE CASCADE came with the constraint.
      await run([`DELETE FROM ${q("mgei_d_owner")} WHERE ${q("id")} = 1`]);
      const conn = await connect();
      try {
        expect(await rows(conn, `SELECT * FROM ${q("mgei_d_item")}`)).toEqual([]);
      } finally {
        await conn.cleanup();
      }
    }, 60000);

    it("takes the constraints and indexes off before the columns in down()", async () => {
      await synchronize(v1);
      const { up, down } = await generate(v2);
      await run(up);

      await run(down);

      expect(await indexNames("mgei_d_item")).toEqual([]);
      expect(await foreignKeys("mgei_d_item")).toEqual([]);
      expect(await columnNames("mgei_d_item")).toEqual(["id", "code", "qty"]);
    }, 60000);

    it("creates the indexes and constraints synchronize creates", async () => {
      await synchronize(v2);
      const synced = {
        indexes: declared(await indexNames("mgei_d_item")),
        foreignKeys: await foreignKeys("mgei_d_item"),
      };
      await dropAll();

      await synchronize(v1);
      await run((await generate(v2)).up);

      expect({
        indexes: declared(await indexNames("mgei_d_item")),
        foreignKeys: await foreignKeys("mgei_d_item"),
      }).toEqual(synced);
    }, 60000);

    it("writes nothing for tables synchronize created", async () => {
      await synchronize(v2);

      expect((await generate(v2)).filePath).toBe("");
    }, 60000);

    it("adds the constraint of a relation whose column is already there", async () => {
      const items = (constrained: boolean) => () => {
        @Entity({ name: "mgei_d_owner" })
        class Owner {
          @PrimaryGeneratedColumn() id!: number;
        }

        @Entity({ name: "mgei_d_item" })
        class Item {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => Owner, () => undefined, {
            createForeignKeyConstraints: constrained,
          })
          @RelationColumn({ name: "owner_id" })
          owner!: Owner;
        }

        return [Owner, Item];
      };
      await synchronize(items(false));

      const { up, down } = await generate(items(true));

      expect(up).toHaveLength(1);
      expect(up[0]).toContain(`ADD CONSTRAINT ${q(ITEM_OWNER_FK)} FOREIGN KEY (${q("owner_id")})`);
      await run(up);
      expect(await foreignKeys("mgei_d_item")).toEqual([
        `${ITEM_OWNER_FK} owner_id -> mgei_d_owner delete=NO ACTION`,
      ]);
      await run(down);
      expect(await foreignKeys("mgei_d_item")).toEqual([]);
    }, 60000);

    it("adds a constraint that references a table the same migration creates", async () => {
      const members = (withTeam: boolean) => () => {
        if (!withTeam) {
          @Entity({ name: "mgei_d_member" })
          class Member {
            @PrimaryGeneratedColumn() id!: number;
          }
          return [Member];
        }

        @Entity({ name: "mgei_d_team" })
        class Team {
          @PrimaryGeneratedColumn() id!: number;
        }

        @Entity({ name: "mgei_d_member" })
        class Member {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => Team, () => undefined)
          @RelationColumn({ name: "team_id" })
          team!: Team;
        }
        return [Team, Member];
      };
      await synchronize(members(false));

      const { up, down } = await generate(members(true));
      await run(up);

      const fk = naming.foreignKeyName("mgei_d_member", "team_id", "mgei_d_team");
      expect(await foreignKeys("mgei_d_member")).toEqual([
        `${fk} team_id -> mgei_d_team delete=NO ACTION`,
      ]);

      await run(down);
      expect(await foreignKeys("mgei_d_member")).toEqual([]);
      expect(await columnNames("mgei_d_team")).toEqual([]);
    }, 60000);

    it("adds an index on a column a constraint already uses, and takes it off again", async () => {
      // MySQL / MariaDB let the constraint use the new index in place of its
      // own, and then refuse to drop an index the constraint needs.
      const items = (indexed: boolean) => () => {
        @Entity({ name: "mgei_d_owner" })
        class Owner {
          @PrimaryGeneratedColumn() id!: number;
        }

        @Entity({ name: "mgei_d_item" })
        class Item {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => Owner, () => undefined)
          @RelationColumn({ name: "owner_id" })
          owner!: Owner;
        }
        if (indexed) Index()(Item.prototype, "owner");

        return [Owner, Item];
      };
      await synchronize(items(false));
      const before = {
        indexes: await indexNames("mgei_d_item"),
        foreignKeys: await foreignKeys("mgei_d_item"),
      };

      const { up, down } = await generate(items(true));

      expect(up).toHaveLength(1);
      expect(up[0]).toContain(`${q("INDEX_mgei_d_item_owner_id")} ON `);
      await run(up);
      expect(declared(await indexNames("mgei_d_item"))).toEqual(["INDEX_mgei_d_item_owner_id"]);

      await run(down);
      expect({
        indexes: await indexNames("mgei_d_item"),
        foreignKeys: await foreignKeys("mgei_d_item"),
      }).toEqual(before);
      expect(before.foreignKeys).toHaveLength(1);
    }, 60000);

    it("adds a full-text index to an existing table", async () => {
      const docs = (indexed: boolean) => () => {
        @Entity({ name: "mgei_d_doc" })
        class Doc {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "text" }) body!: string;
        }
        if (indexed) FullTextIndex(["body"])(Doc);
        return [Doc];
      };
      await synchronize(docs(false));

      const { up, down } = await generate(docs(true));

      expect(up).toHaveLength(1);
      expect(up[0]).toContain(q("fts_mgei_d_doc_body"));
      await run(up);
      expect(await indexNames("mgei_d_doc")).toEqual(["fts_mgei_d_doc_body"]);
      expect((await generate(docs(true))).filePath).toBe("");
      await run(down);
      expect(await indexNames("mgei_d_doc")).toEqual([]);
    }, 60000);

    if (type === "postgres") {
      it("adds a JSON path index to an existing table", async () => {
        const docs = (indexed: boolean) => () => {
          @Entity({ name: "mgei_d_doc" })
          class Doc {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "jsonb", nullable: true }) data!: unknown;
          }
          if (indexed) JsonIndex({ path: "tags" })(Doc.prototype, "data");
          return [Doc];
        };
        await synchronize(docs(false));

        const { up, down } = await generate(docs(true));

        expect(up).toEqual([
          `CREATE INDEX IF NOT EXISTS "idx_mgei_d_doc_data_tags_gin" ON "public"."mgei_d_doc" USING gin (("data" -> 'tags'))`,
        ]);
        await run(up);
        expect(await indexNames("mgei_d_doc")).toEqual(["idx_mgei_d_doc_data_tags_gin"]);
        expect((await generate(docs(true))).filePath).toBe("");
        await run(down);
        expect(await indexNames("mgei_d_doc")).toEqual([]);
      }, 60000);

      it("matches an index name PostgreSQL cut to 63 bytes", async () => {
        const table = "mgei_d_a_table_name_long_enough_to_push_index_names";
        const longs = (indexed: boolean) => () => {
          @Entity({ name: table })
          class Long {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 20 }) description_text!: string;
          }
          if (indexed) Index()(Long.prototype, "description_text");
          return [Long];
        };
        await synchronize(longs(false));

        await run((await generate(longs(true))).up);

        const [stored] = await indexNames(table);
        expect(stored).toBe(`INDEX_${table}_description_text`.slice(0, 63));
        expect((await generate(longs(true))).filePath).toBe("");
      }, 60000);

      it("adds the index and constraint of a table pinned to a schema", async () => {
        const pinned = (extended: boolean) => () => {
          @Entity({ name: "mgei_d_owner" })
          class Owner {
            @PrimaryGeneratedColumn() id!: number;
          }

          if (!extended) {
            @Entity({ name: "mgei_d_item", schema: PINNED_SCHEMA })
            class Item {
              @PrimaryGeneratedColumn() id!: number;
              @Column({ type: "varchar", length: 20 }) code!: string;
            }
            return [Owner, Item];
          }

          @Entity({ name: "mgei_d_item", schema: PINNED_SCHEMA })
          class Item {
            @PrimaryGeneratedColumn() id!: number;
            @Index() @Column({ type: "varchar", length: 20 }) code!: string;
            @ManyToOne(() => Owner, () => undefined)
            @RelationColumn({ name: "owner_id" })
            owner!: Owner;
          }
          return [Owner, Item];
        };
        await synchronize(pinned(false));

        const { up, down } = await generate(pinned(true));
        await run(up);

        expect(await indexNames("mgei_d_item", PINNED_SCHEMA)).toEqual([
          "INDEX_mgei_d_item_code",
        ]);
        expect(await foreignKeys("mgei_d_item", PINNED_SCHEMA)).toEqual([
          `${ITEM_OWNER_FK} owner_id -> mgei_d_owner delete=NO ACTION`,
        ]);
        expect((await generate(pinned(true))).filePath).toBe("");

        await run(down);
        expect(await indexNames("mgei_d_item", PINNED_SCHEMA)).toEqual([]);
        expect(await foreignKeys("mgei_d_item", PINNED_SCHEMA)).toEqual([]);
      }, 60000);
    }
  },
);
