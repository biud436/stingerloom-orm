/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` on a PostgreSQL connection with the `schema` option
 * compares and writes against that schema, the one `synchronize` uses.
 *
 * The connection sets its search_path to `schema`, so synchronize creates
 * unpinned tables there. migrate:generate read the catalog of `public`
 * instead: on a database synchronize had just built it found every table
 * missing and wrote `CREATE TABLE "public"."..."`, and on a schema that also
 * held a table of the same name in `public` it diffed against that table.
 *
 * Each case builds the old schema with synchronize, generates a migration
 * for the new entities through the CLI, runs it on a connection with the
 * same option, and reads the catalog.
 *
 * PostgreSQL only: the MySQL-only CI job sets INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getPostgresConfig } from "./helpers/driver-config";

const INTEGRATION =
  process.env.INTEGRATION_TEST === "true" &&
  process.env.INTEGRATION_TEST_POSTGRES !== "false";
const integrationDescribe = INTEGRATION ? describe : describe.skip;

const APP = "mgcs_app";
const OTHER = "mgcs_other";
const PG = { ...getPostgresConfig(), schema: APP };

/** Thing as first deployed. */
function v1(): any[] {
  @Entity({ name: "mgcs_thing" })
  class Thing {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
  }
  return [Thing];
}

/**
 * Thing gained an index, an enum column and a relation to a new table; a new
 * entity is pinned to another schema.
 */
function v2(): any[] {
  @Entity({ name: "mgcs_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
  }

  @Entity({ name: "mgcs_thing" })
  class Thing {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "enum", enumValues: ["open", "closed"], nullable: true })
    status!: string | null;
    @ManyToOne(() => Owner, () => undefined)
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
  }

  @Entity({ name: "mgcs_pinned", schema: OTHER })
  class Pinned {
    @PrimaryGeneratedColumn() id!: number;
  }

  return [Owner, Thing, Pinned];
}

integrationDescribe(
  "[Integration][PostgreSQL] migrate:generate uses the connection's schema",
  () => {
    let dir: string;

    async function query(statements: string[], schema?: string): Promise<any[][]> {
      resetMetadata();
      const conn = await createTestConnection(
        { ...getPostgresConfig(), ...(schema ? { schema } : {}), synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
      try {
        const results: any[][] = [];
        for (const statement of statements) {
          results.push((await conn.em.query(statement)) as unknown as any[]);
        }
        return results;
      } finally {
        await conn.cleanup();
      }
    }

    async function reset(): Promise<void> {
      await query([
        `DROP SCHEMA IF EXISTS "${APP}" CASCADE`,
        `DROP SCHEMA IF EXISTS "${OTHER}" CASCADE`,
        `DROP TABLE IF EXISTS "public"."mgcs_thing" CASCADE`,
        `DROP TABLE IF EXISTS "public"."mgcs_owner" CASCADE`,
        `CREATE SCHEMA "${APP}"`,
        `CREATE SCHEMA "${OTHER}"`,
      ]);
    }

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgcs-"));
      await reset();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await query([
        `DROP SCHEMA IF EXISTS "${APP}" CASCADE`,
        `DROP SCHEMA IF EXISTS "${OTHER}" CASCADE`,
        `DROP TABLE IF EXISTS "public"."mgcs_thing" CASCADE`,
      ]);
      resetMetadata();
    }, 30000);

    async function synchronize(entities: () => any[]): Promise<void> {
      resetMetadata();
      const conn = await createTestConnection(
        { ...PG, synchronize: true, logging: false },
        () => ({ entities: entities() }),
      );
      await conn.cleanup();
    }

    async function generate(
      entities: () => any[],
    ): Promise<{ up: string[]; down: string[]; filePath: string }> {
      resetMetadata();
      const cli = new MigrationCli([], {
        ...PG,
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

    /** Runs statements on a connection with the same `schema` option. */
    const run = (statements: string[]) => query(statements, APP);

    /** Tables, columns, indexes, constraints and enum types of the test schemas. */
    async function catalog(): Promise<Record<string, string[]>> {
      const schemas = `('${APP}', '${OTHER}', 'public')`;
      const [tables, columns, indexes, foreignKeys, enums] = await query([
        `SELECT table_schema || '.' || table_name AS v FROM information_schema.tables WHERE table_schema IN ${schemas} AND table_name LIKE 'mgcs_%'`,
        `SELECT table_schema || '.' || table_name || '.' || column_name || ' ' || udt_schema || '.' || udt_name AS v FROM information_schema.columns WHERE table_schema IN ${schemas} AND table_name LIKE 'mgcs_%'`,
        `SELECT schemaname || '.' || indexname AS v FROM pg_indexes WHERE schemaname IN ${schemas} AND tablename LIKE 'mgcs_%' AND indexname NOT LIKE '%_pkey'`,
        `SELECT nsp.nspname || '.' || con.conname || ' -> ' || ref.relnamespace::regnamespace || '.' || ref.relname AS v FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace JOIN pg_class ref ON ref.oid = con.confrelid WHERE con.contype = 'f' AND nsp.nspname IN ${schemas} AND rel.relname LIKE 'mgcs_%'`,
        `SELECT n.nspname || '.' || t.typname AS v FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname IN ${schemas} AND t.typname LIKE '%mgcs%'`,
      ]);
      const sorted = (rows: any[]) => rows.map((row) => String(row.v)).sort();
      return {
        tables: sorted(tables),
        columns: sorted(columns),
        indexes: sorted(indexes),
        foreignKeys: sorted(foreignKeys),
        enums: sorted(enums),
      };
    }

    it("writes nothing for a schema synchronize built", async () => {
      await synchronize(v1);

      expect((await generate(v1)).filePath).toBe("");
    }, 60000);

    it("compares with the table in its schema, not a namesake in public", async () => {
      await query([`CREATE TABLE "public"."mgcs_thing" ("id" SERIAL PRIMARY KEY)`]);
      await synchronize(v1);

      expect((await generate(v1)).filePath).toBe("");
    }, 60000);

    it("qualifies what it creates with the connection's schema", async () => {
      await synchronize(v1);

      const { up } = await generate(v2);

      const fk = new DefaultNamingStrategy().foreignKeyName(
        "mgcs_thing",
        "owner_id",
        "mgcs_owner",
      );
      expect(up).toEqual(
        expect.arrayContaining([
          `CREATE TABLE IF NOT EXISTS "${APP}"."mgcs_owner" ("id" SERIAL NOT NULL PRIMARY KEY)`,
          `CREATE TABLE IF NOT EXISTS "${OTHER}"."mgcs_pinned" ("id" SERIAL NOT NULL PRIMARY KEY)`,
          `CREATE INDEX IF NOT EXISTS "INDEX_mgcs_thing_code" ON "${APP}"."mgcs_thing" ("code")`,
        ]),
      );
      expect(up.find((s) => s.includes(`ADD CONSTRAINT "${fk}"`))).toContain(
        `ALTER TABLE "${APP}"."mgcs_thing" ADD CONSTRAINT "${fk}" FOREIGN KEY ("owner_id") REFERENCES "${APP}"."mgcs_owner"("id")`,
      );
      expect(up.filter((s) => s.includes(`"public"`))).toEqual([]);
    }, 60000);

    it("builds what synchronize builds, and nothing in public", async () => {
      await synchronize(v2);
      const synced = await catalog();
      await reset();

      await synchronize(v1);
      await run((await generate(v2)).up);

      expect(await catalog()).toEqual(synced);
      expect(synced.tables).toEqual([
        `${APP}.mgcs_owner`,
        `${APP}.mgcs_thing`,
        `${OTHER}.mgcs_pinned`,
      ]);
      expect(synced.indexes).toEqual([`${APP}.INDEX_mgcs_thing_code`]);
      expect(synced.foreignKeys).toHaveLength(1);
      expect(synced.foreignKeys[0]).toMatch(new RegExp(`^${APP}\\..* -> ${APP}\\.mgcs_owner$`));
    }, 60000);

    it("finds nothing more to write once the migration ran", async () => {
      await synchronize(v1);
      await run((await generate(v2)).up);

      expect((await generate(v2)).filePath).toBe("");
    }, 60000);

    it("takes the schema back to where it was in down()", async () => {
      await synchronize(v1);
      const before = await catalog();
      const { up, down } = await generate(v2);
      await run(up);

      await run(down);

      expect(await catalog()).toEqual(before);
    }, 60000);
  },
);
