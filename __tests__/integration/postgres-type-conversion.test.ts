/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Changing the type of a PostgreSQL column that holds data, with
 * `synchronize: true` and with a migration that `migrate:generate` writes.
 *
 * PostgreSQL converts text to another type, and between integer and boolean,
 * only with a USING expression, and refuses a default it cannot convert. Both
 * paths left them out, so these changes failed. A generated `down()` named the
 * old type without its length, or as `USER-DEFINED` / `ARRAY`, which are not
 * types.
 *
 * Runs only under INTEGRATION_TEST=true; can be disabled with
 * INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, PrimaryGeneratedColumn } from "../../src";
import type { ColumnOption } from "../../src/decorators/Column";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers } from "./helpers/driver-config";

const postgres = (process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : []).find(
  ({ type }) => type === "postgres",
);
const integrationDescribe = postgres ? describe : describe.skip;
const TABLE = "ptc_item";
const ENUM = `${TABLE}_v_enum`;

/** [title, column before, its value, declaration, column after] */
interface Case {
  title: string;
  before: string;
  value: string;
  declared: ColumnOption;
  after: { type: string; def: string | null; value: string };
}

const CASES: Case[] = [
  {
    title: "varchar to int, with a default",
    before: "varchar(20) NOT NULL DEFAULT '7'",
    value: "42",
    declared: { type: "int", default: 7 },
    after: { type: "integer", def: "7", value: "42" },
  },
  {
    title: "varchar to int, with a default the entity does not declare",
    before: "varchar(20) NOT NULL DEFAULT 'none'",
    value: "42",
    declared: { type: "int" },
    after: { type: "integer", def: null, value: "42" },
  },
  {
    title: "varchar to uuid",
    before: "varchar(36) NOT NULL",
    value: "0b9f8a52-3c1e-4d7a-9a53-1f1c5f0f7a11",
    declared: { type: "uuid" },
    after: { type: "uuid", def: null, value: "0b9f8a52-3c1e-4d7a-9a53-1f1c5f0f7a11" },
  },
  {
    title: "text to jsonb",
    before: "text NOT NULL",
    value: '{"a": 1}',
    declared: { type: "jsonb" },
    after: { type: "jsonb", def: null, value: '{"a": 1}' },
  },
  {
    title: "varchar to boolean",
    before: "varchar(5) NOT NULL DEFAULT 'false'",
    value: "true",
    declared: { type: "boolean", default: false },
    after: { type: "boolean", def: "false", value: "true" },
  },
  {
    title: "varchar to an enum",
    before: "varchar(10) NOT NULL DEFAULT 'a'",
    value: "b",
    declared: { type: "enum", enumValues: ["a", "b"], default: "a" },
    after: { type: ENUM, def: `'a'::${ENUM}`, value: "b" },
  },
  {
    title: "text to an array",
    before: "text NOT NULL",
    value: "{a,b}",
    declared: { type: "array", arrayElementType: "text" } as ColumnOption,
    after: { type: "text[]", def: null, value: "{a,b}" },
  },
  {
    title: "boolean to int",
    before: "boolean NOT NULL DEFAULT true",
    value: "true",
    declared: { type: "int", default: 1 },
    after: { type: "integer", def: "1", value: "1" },
  },
  {
    title: "int to varchar, which needs no USING",
    before: "integer NOT NULL DEFAULT 7",
    value: "42",
    declared: { type: "varchar", length: 20, default: "7" },
    after: { type: "character varying(20)", def: "'7'::character varying", value: "42" },
  },
  {
    title: "int to varchar with default: null",
    before: "integer DEFAULT 7",
    value: "42",
    declared: { type: "varchar", length: 20, nullable: true, default: null },
    after: { type: "character varying(20)", def: null, value: "42" },
  },
  {
    title: "varchar to int, over a DEFAULT NULL",
    before: "varchar(20) DEFAULT NULL",
    value: "42",
    declared: { type: "int", nullable: true },
    after: { type: "integer", def: null, value: "42" },
  },
  {
    title: "bytea to text",
    before: "bytea NOT NULL",
    value: "\\x6100ff62",
    declared: { type: "text" },
    after: { type: "text", def: null, value: "\\x6100ff62" },
  },
  {
    title: "an array to text",
    before: "integer[] NOT NULL",
    value: "{1,2}",
    declared: { type: "text" },
    after: { type: "text", def: null, value: "{1,2}" },
  },
  {
    title: "a longer varchar",
    before: "varchar(20) NOT NULL DEFAULT 'x'",
    value: "abc",
    declared: { type: "varchar", length: 50 },
    after: { type: "character varying(50)", def: "'x'::character varying", value: "abc" },
  },
  {
    title: "numeric to int",
    before: "numeric(20,6) NOT NULL",
    value: "42.000000",
    declared: { type: "int" },
    after: { type: "integer", def: null, value: "42" },
  },
];

integrationDescribe(
  "[Integration][PostgreSQL] changing the type of a column",
  () => {
    const options = postgres?.options;
    let dir: string;

    async function connected<R>(
      synchronize: boolean | { mode: true; failOnDestructiveChange: boolean },
      entities: () => any[],
      use: (em: any) => Promise<R>,
    ): Promise<R> {
      const conn = await createTestConnection(
        { ...options, synchronize, logging: false },
        () => ({ entities: entities() }),
      );
      try {
        return await use(conn.em);
      } finally {
        await conn.cleanup();
      }
    }

    const run = (...statements: string[]) =>
      connected(false, () => [], async (em) => {
        for (const statement of statements) await em.query(statement);
      });

    const drop = () =>
      run(`DROP TABLE IF EXISTS "${TABLE}"`, `DROP TYPE IF EXISTS "${ENUM}"`);

    /** The column's type and default, and the value of the only row. */
    const read = () =>
      connected(false, () => [], async (em) => {
        const [column] = await em.query(
          `SELECT format_type(a.atttypid, a.atttypmod) AS type, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = '"${TABLE}"'::regclass AND a.attname = 'v'`,
        );
        const [row] = await em.query(`SELECT v::text AS value FROM "${TABLE}"`);
        return { type: column.type, def: column.def, value: row.value };
      });

    const entity = (declared: ColumnOption) => () => {
      class Item {
        id!: number;
        v!: unknown;
      }
      PrimaryGeneratedColumn()(Item.prototype, "id");
      Column(declared)(Item.prototype, "v");
      Entity({ name: TABLE })(Item);
      return [Item];
    };

    async function generate(entities: () => any[]): Promise<{ up: string[]; down: string[] }> {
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
    }

    const create = (before: string, value: string) =>
      run(
        `CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, v ${before})`,
        `INSERT INTO "${TABLE}" (v) VALUES ('${value}')`,
      );

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-ptc-"));
      await drop();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await drop();
    }, 30000);

    it.each(CASES)("synchronize: $title", async ({ before, value, declared, after }) => {
      await create(before, value);
      await connected(true, entity(declared), async () => undefined);
      expect(await read()).toEqual(after);
    }, 60000);

    it.each(CASES)(
      "migrate:generate: $title, and back",
      async ({ before, value, declared, after }) => {
        await create(before, value);
        const original = await read();
        const { up, down } = await generate(entity(declared));
        await run(...up);
        expect(await read()).toEqual(after);
        // Nothing is left to change.
        expect((await generate(entity(declared))).up).toEqual([]);
        await run(...down);
        expect(await read()).toEqual(original);
      },
      60000,
    );

    it("an enum to varchar, and back to the enum's own type", async () => {
      await run(`CREATE TYPE "${ENUM}" AS ENUM ('a', 'b')`);
      await create(`"${ENUM}" NOT NULL DEFAULT 'a'`, "b");
      const original = await read();
      const { up, down } = await generate(
        entity({ type: "varchar", length: 10, default: "a" }),
      );
      await run(...up);
      expect(await read()).toEqual({
        type: "character varying(10)",
        def: "'a'::character varying",
        value: "b",
      });
      await run(...down);
      expect(await read()).toEqual(original);
    }, 60000);

    it.each<[string, string, string, ColumnOption, string | null]>([
      ["text to uuid", "text", "0b9f8a52-3c1e-4d7a-9a53-1f1c5f0f7a11", { type: "uuid" }, null],
      ["int to boolean", "integer", "1", { type: "boolean" }, null],
      ["boolean to int", "boolean", "true", { type: "int" }, "integer"],
    ])("failOnDestructiveChange and %s", async (_title, before, value, declared, changed) => {
      await create(`${before} NOT NULL`, value);
      const boot = connected(
        { mode: true, failOnDestructiveChange: true },
        entity(declared),
        async () => undefined,
      );
      if (changed) await boot;
      else await expect(boot).rejects.toMatchObject({ code: "ORM_SCHEMA_SYNC_DESTRUCTIVE_CHANGE" });
      expect((await read()).type).toBe(changed ?? before);
    }, 60000);

    it("a uuid key keeps generating its values", async () => {
      await run(
        `CREATE TABLE "${TABLE}" (id varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(), v integer NOT NULL)`,
        `INSERT INTO "${TABLE}" (v) VALUES (1)`,
      );
      let Item: any;
      const entities = () => {
        class UuidItem {
          id!: string;
          v!: number;
        }
        PrimaryGeneratedColumn("uuid")(UuidItem.prototype, "id");
        Column({ type: "int" })(UuidItem.prototype, "v");
        Entity({ name: TABLE })(UuidItem);
        return [(Item = UuidItem)];
      };
      await connected(true, entities, async (em) => {
        await em.save(Item, { v: 2 });
        const rows = await em.find(Item, { orderBy: { v: "ASC" } });
        expect(rows.map((row: any) => row.v)).toEqual([1, 2]);
        const [{ type }] = await em.query(`SELECT pg_typeof(id)::text AS type FROM "${TABLE}"`);
        expect(type).toBe("uuid");
      });
    }, 60000);

    it("int to boolean refuses a number other than 0 and 1", async () => {
      await create("integer NOT NULL", "2");
      const original = await read();
      const { up } = await generate(entity({ type: "boolean" }));
      await expect(run(...up)).rejects.toThrow(/invalid input syntax for type boolean/);
      expect(await read()).toEqual(original);

      await run(`UPDATE "${TABLE}" SET v = 1`, ...up);
      expect(await read()).toEqual({ type: "boolean", def: null, value: "true" });
    }, 60000);

    it("a value that does not fit the new type leaves the column as it was", async () => {
      await create("varchar(20) NOT NULL DEFAULT '7'", "abc");
      const original = await read();
      await connected(true, entity({ type: "int", default: 7 }), async () => undefined);
      expect(await read()).toEqual(original);

      const { up } = await generate(entity({ type: "int", default: 7 }));
      await expect(run(...up)).rejects.toThrow(/invalid input syntax/);
      expect(await read()).toEqual(original);
    }, 60000);
  },
);
