/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Tables that introspection used to read, name or recreate as something else.
 * Each case creates tables with plain DDL, generates their entities, recreates
 * the tables from them, and reads both back.
 */
import "reflect-metadata";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseClient } from "../../../src/DatabaseClient";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import type { EntityManager } from "../../../src/core/EntityManager";
import { ENTITY_TOKEN } from "../../../src/decorators/Entity";
import type { EntityCodeStyle } from "../../../src/introspection/EntityCodeBuilder";
import {
  type GeneratedEntity,
  IntrospectionGenerator,
  type IntrospectionQueryFn,
} from "../../../src/introspection/IntrospectionGenerator";
import type { TableIR } from "../../../src/introspection/SchemaIR";
import { loadGenerated, SRC_INDEX, typeCheck, writeGenerated } from "../../helpers/generatedEntities";
import { createTestConnection } from "./test-connection";

type Query = IntrospectionQueryFn;

interface Reading {
  tables: Map<string, TableIR>;
  entities: GeneratedEntity[];
  code: Map<string, string>;
}

interface Copy {
  em: EntityManager;
  query: Query;
  /** The generated class of a table. */
  entity: (table: string) => any;
}

const P = `if${Date.now().toString().slice(-6)}_`;

export function defineIntrospectionFidelitySuite(
  label: string,
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: introspection of tables that are easy to misread`, () => {
    let dir: string;
    let connection: Partial<DatabaseClientOptions>;
    let type: "postgres" | "mysql" | "sqlite";
    let q: (name: string) => string;
    let runs = 0;

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "stg-fidelity-"));
      connection = options();
      type = connection.type as typeof type;
      const quote = type === "mysql" ? "`" : '"';
      q = (name) => `${quote}${name}${quote}`;
    });

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    async function connect<T>(
      fn: (query: Query, em: EntityManager) => Promise<T>,
      overrides: Partial<DatabaseClientOptions>,
      entities?: () => any[],
    ): Promise<T> {
      const conn = await createTestConnection(
        {
          ...connection,
          ...overrides,
          synchronize: entities ? { mode: true, continueOnError: false } : false,
          logging: false,
        } as any,
        () => ({ entities: entities?.() ?? [] }),
      );
      const connector = DatabaseClient.getInstance().getConnection();
      try {
        return await fn((statement) => connector.query(statement as string), conn.em);
      } finally {
        await conn.cleanup();
      }
    }

    async function read(query: Query, tables: string[], style: EntityCodeStyle): Promise<Reading> {
      const generator = new IntrospectionGenerator(query, type, {
        includeTables: tables,
        codeBuilderOptions: { importPath: SRC_INDEX, style },
      });
      const { tables: read } = await generator.readSchema();
      const entities = await generator.generate();
      return {
        tables: new Map(read.map((table) => [table.name, table])),
        entities,
        code: new Map(entities.map((entity) => [entity.fileName, entity.code])),
      };
    }

    /**
     * Creates `ddl`, whose tables are `tables` in the order they are created,
     * generates their entities and recreates them. `inCopy` runs on the copy.
     */
    async function roundTrip(
      tables: string[],
      ddl: string[],
      { style = "decorator", inCopy }: { style?: EntityCodeStyle; inCopy?: (copy: Copy) => Promise<void> } = {},
    ): Promise<{ first: Reading; second: Reading }> {
      const run = `${runs++}`;
      const file = (name: string) => (type === "sqlite" ? { database: join(dir, `${run}-${name}.sqlite`) } : {});
      const drop = async (query: Query) => {
        for (const table of [...tables].reverse()) await query(`DROP TABLE IF EXISTS ${q(table)}`);
      };
      try {
        const first = await connect(async (query) => {
          await drop(query);
          // Only INTEGER PRIMARY KEY is recreated as it was on SQLite.
          for (const statement of ddl) {
            await query(type === "sqlite" ? statement.replace("id INT PRIMARY KEY", "id INTEGER PRIMARY KEY") : statement);
          }
          const reading = await read(query, tables, style);
          await drop(query);
          return reading;
        }, file("source"));
        const paths = await writeGenerated(join(dir, run), first.code);
        expect(typeCheck(paths)).toEqual([]);
        let entities: any[] = [];
        const second = await connect(
          async (query, em) => {
            const reading = await read(query, tables, style);
            await inCopy?.({
              em,
              query,
              entity: (table) => entities.find((e) => Reflect.getMetadata(ENTITY_TOKEN, e)?.name === table),
            });
            return reading;
          },
          file("copy"),
          () => (entities = loadGenerated(paths)),
        );
        return { first, second };
      } finally {
        await connect(drop, file("source"));
      }
    }

    const notesOf = ({ entities }: Reading) => entities.flatMap((entity) => entity.notes);
    const indexesOf = ({ tables }: Reading, table: string) =>
      tables.get(table)!.indexes.map(({ name, columns, unique }) => ({ name, columns, unique }));

    describe.each<EntityCodeStyle>(["decorator", "code-first"])("in %s style", (style) => {
      it("keeps columns and join columns with similar names apart", async () => {
        const [members, logs] = [`${P}members`, `${P}logs`];
        const { first, second } = await roundTrip(
          [members, logs],
          [
            `CREATE TABLE ${q(members)} (org_id INT NOT NULL, user_id INT NOT NULL, note INT NOT NULL, PRIMARY KEY (org_id, user_id))`,
            `CREATE UNIQUE INDEX ${q(`${P}note`)} ON ${q(members)} (note)`,
            `CREATE TABLE ${q(logs)} (
               id INT PRIMARY KEY,
               user_id INT,
               created_by VARCHAR(20),
               to_string VARCHAR(20),
               value_of INT,
               ${q("orgId")} INT,
               ${q("userId")} INT,
               ${q("createdBy")} INT NOT NULL,
               FOREIGN KEY (${q("orgId")}, ${q("userId")}) REFERENCES ${q(members)} (org_id, user_id),
               FOREIGN KEY (${q("createdBy")}) REFERENCES ${q(members)} (note)
             )`,
            `CREATE UNIQUE INDEX ${q(`${P}ux`)} ON ${q(logs)} (${q("createdBy")}, id)`,
          ],
          {
            style,
            inCopy: async ({ em, query, entity }) => {
              await query(`INSERT INTO ${q(members)} (org_id, user_id, note) VALUES (1, 2, 3)`);
              await query(
                `INSERT INTO ${q(logs)} (id, user_id, created_by, to_string, value_of, ${q("orgId")}, ${q("userId")}, ${q("createdBy")}) VALUES (5, 99, 'kim', 's', 7, 1, 2, 3)`,
              );
              const log: any = await em.findOne(entity(logs), { where: { id: 5 } as any });
              log.valueOf_ = 8;
              await em.save(entity(logs), log);
              const [row] = ((rows) => rows.results ?? rows)(await query(`SELECT * FROM ${q(logs)}`));
              expect(row).toMatchObject({
                user_id: 99, created_by: "kim", to_string: "s", value_of: 8, orgId: 1, userId: 2, createdBy: 3,
              });
            },
          },
        );
        const unique = { name: `${P}ux`, columns: ["createdBy", "id"], unique: true };
        expect(indexesOf(first, logs)).toContainEqual(unique);
        expect(indexesOf(second, logs)).toContainEqual(unique);
        expect(second.code).toEqual(first.code);
      }, 120000);

      it("names an index whose generated name is another's", async () => {
        const [order, item] = [`${P}order`, `${P}order_item`];
        const { first, second } = await roundTrip(
          [order, item],
          [
            `CREATE TABLE ${q(order)} (id INT PRIMARY KEY, item_status VARCHAR(10), state VARCHAR(10), code INT, kind INT)`,
            `CREATE INDEX ${q(`${P}a1`)} ON ${q(order)} (item_status)`,
            `CREATE INDEX ${q(`${P}a2`)} ON ${q(order)} (state)`,
            // The name the ORM gives an index on "code".
            `CREATE INDEX ${q(`INDEX_${order}_code`)} ON ${q(order)} (kind, id)`,
            `CREATE INDEX ${q(`${P}a3`)} ON ${q(order)} (code)`,
            `CREATE TABLE ${q(item)} (id INT PRIMARY KEY, status VARCHAR(10))`,
            `CREATE INDEX ${q(`${P}b1`)} ON ${q(item)} (status)`,
          ],
          { style },
        );
        const names = (reading: Reading, table: string) => new Map(indexesOf(reading, table).map((i) => [i.columns.join(), i.name]));
        expect([...names(second, order).keys()].sort()).toEqual([...names(first, order).keys()].sort());
        expect(names(second, order).get("code")).toBe(`${P}a3`);
        expect(names(second, order).get("state")).toBe(`INDEX_${order}_state`);
        // Index names are the table's own on MySQL, so nothing is in the way there.
        const kept = type !== "mysql";
        expect(names(second, order).get("item_status")).toBe(kept ? `${P}a1` : `INDEX_${order}_item_status`);
        expect(names(second, item).get("status")).toBe(kept ? `${P}b1` : `INDEX_${item}_status`);
        expect(notesOf(first)).toEqual([]);
        expect(second.code).toEqual(first.code);
      }, 120000);
    });

    it("names a table and a column with characters no identifier can hold", async () => {
      const table = `${P}m²`;
      const { first, second } = await roundTrip(
        [table],
        [`CREATE TABLE ${q(table)} (id INT PRIMARY KEY, ${q("①")} INT, ${q("area_½")} INT)`],
      );
      expect(second.tables.get(table)!.columns.map((c) => c.name)).toEqual(["id", "①", "area_½"]);
      expect(second.code).toEqual(first.code);
    }, 60000);

    it("declares a unique index without its order and says so", async () => {
      const table = `${P}ranks`;
      const { first, second } = await roundTrip(
        [table],
        [
          `CREATE TABLE ${q(table)} (id INT PRIMARY KEY, a INT, b INT)`,
          `CREATE UNIQUE INDEX ${q(`${P}ux_desc`)} ON ${q(table)} (a DESC)`,
          `CREATE INDEX ${q(`${P}ix_desc`)} ON ${q(table)} (a, b DESC)`,
        ],
      );
      expect(notesOf(first)).toEqual([
        expect.stringMatching(/ix_desc" is not declared: DESC on b /),
        expect.stringMatching(/ux_desc" is declared without DESC on a:/),
      ]);
      expect(indexesOf(second, table)).toEqual([{ name: `${P}ux_desc`, columns: ["a"], unique: true }]);
    }, 60000);

    it("reads what only this database has", async () => {
      if (type === "sqlite") {
        const { first, second } = await roundTrip(
          ["users", "profiles", "counters", "notes"],
          [
            `CREATE TABLE users (id INTEGER PRIMARY KEY)`,
            `CREATE TABLE profiles (user_id INTEGER PRIMARY KEY REFERENCES users (id), bio TEXT)`,
            `CREATE TABLE counters (user_id INTEGER PRIMARY KEY AUTOINCREMENT REFERENCES users (id), n INTEGER)`,
            `CREATE TABLE notes (
               id INTEGER PRIMARY KEY,
               price TEXT DEFAULT 1.10,
               code TEXT DEFAULT 007,
               plain TEXT DEFAULT 5,
               flag TEXT DEFAULT TRUE,
               data BLOB DEFAULT 5,
               big INTEGER DEFAULT 5000000000
             )`,
          ],
          {
            inCopy: async ({ em, query, entity }) => {
              await em.save(entity("users"), {});
              await em.save(entity("profiles"), { userId: 1, bio: "x" });
              expect(await query("SELECT * FROM profiles")).toEqual([{ user_id: 1, bio: "x" }]);
              await query("INSERT INTO notes (id) VALUES (1)");
              expect(await query("SELECT * FROM notes")).toEqual([
                { id: 1, price: "1.1", code: "7", plain: "5", flag: "1", data: 5, big: 5000000000 },
              ]);
            },
          },
        );
        const identity = (reading: Reading) =>
          ["users", "profiles", "counters"].map((name) => reading.tables.get(name)!.columns[0].identity);
        expect(identity(first)).toEqual([true, false, true]);
        expect(identity(second)).toEqual([true, false, true]);
        expect(second.code).toEqual(first.code);
      } else if (type === "postgres") {
        const [people, tasks] = [`${P}people`, `${P}tasks`];
        const { first, second } = await roundTrip(
          [people, tasks],
          [
            `CREATE TABLE ${q(people)} (tenant_id INT NOT NULL, id INT NOT NULL, code INT NOT NULL UNIQUE, PRIMARY KEY (tenant_id, id))`,
            `CREATE TABLE ${q(tasks)} (
               id INT PRIMARY KEY,
               email VARCHAR(50),
               n INT,
               code INT,
               "Code" INT NOT NULL REFERENCES ${q(people)} (code),
               tenant_id INT NOT NULL,
               author_id INT,
               FOREIGN KEY (tenant_id, author_id) REFERENCES ${q(people)} (tenant_id, id) ON DELETE SET NULL (author_id)
             )`,
            `CREATE INDEX ${q(`${P}i1`)} ON ${q(tasks)} (n NULLS FIRST)`,
            `CREATE INDEX ${q(`${P}i2`)} ON ${q(tasks)} (n DESC NULLS LAST)`,
            `CREATE INDEX ${q(`${P}i3`)} ON ${q(tasks)} (email varchar_pattern_ops)`,
            `CREATE INDEX ${q(`${P}i4`)} ON ${q(tasks)} (email COLLATE "C" DESC)`,
            `CREATE INDEX ${q(`${P}i5`)} ON ${q(tasks)} (lower(email) DESC)`,
            // Another name of the default operator class.
            `CREATE INDEX ${q(`${P}i6`)} ON ${q(tasks)} (email varchar_ops)`,
          ],
        );
        const notes = notesOf(first).filter((note) => !note.includes("COLLATE \"C\" is not"));
        const options = notes.flatMap((note) => /i(\d)" is not declared: (.*) cannot/.exec(note)?.slice(1).join(" ") ?? []);
        expect(options).toEqual([
          "1 NULLS FIRST on n",
          "2 DESC NULLS LAST on n",
          "3 varchar_pattern_ops on email",
          '4 COLLATE "C" DESC on email',
          "5 expression lower(email::text) DESC",
        ]);
        expect(notes.filter((note) => note.includes("ON DELETE"))).toEqual([
          expect.stringContaining("ON DELETE SET NULL (author_id) is declared as SET NULL on every column of the key"),
        ]);
        expect(indexesOf(second, tasks).map((index) => index.columns)).toEqual([["email"]]);
        const nullable = ({ tables }: Reading) => tables.get(tasks)!.columns.filter((c) => c.nullable).map((c) => c.name);
        expect(nullable(first)).toEqual(["email", "n", "code", "author_id"]);
        expect(nullable(second)).toEqual(nullable(first));
      } else {
        const [counts, prices] = [`${P}counts`, `${P}prices`];
        const mariaDb = await connect(async (query) => {
          const rows = await query("SELECT VERSION() AS version");
          return /mariadb/i.test((rows.results ?? rows)[0].version);
        }, {});
        const { first, second } = await roundTrip(
          [counts, prices],
          [
            `CREATE TABLE ${q(counts)} (id INT PRIMARY KEY, level TINYINT(1) UNSIGNED, flag TINYINT(1), top INT UNSIGNED DEFAULT 4294967295, low INT UNSIGNED DEFAULT 5)`,
            `CREATE TABLE ${q(prices)} (id INT PRIMARY KEY, price INT ${mariaDb ? ", since TIMESTAMP(6) GENERATED ALWAYS AS ROW START, until TIMESTAMP(6) GENERATED ALWAYS AS ROW END, PERIOD FOR SYSTEM_TIME (since, until)) WITH SYSTEM VERSIONING" : ")"}`,
          ],
          {
            inCopy: async ({ em, entity }) => {
              await em.save(entity(counts), { id: 1, level: 200, flag: true });
              expect(await em.findOne(entity(counts), { where: { id: 1 } as any })).toMatchObject({ level: 200, flag: true, low: 5 });
            },
          },
        );
        expect(notesOf(first).filter((note) => note.startsWith("level: "))).toEqual([expect.stringMatching(/tinyint.* unsigned/)]);
        expect(notesOf(first)).toContainEqual('top: DEFAULT 4294967295 is not declared: it is out of the range of "INT".');
        expect(second.tables.get(counts)!.columns.map((c) => c.default)).toEqual([
          undefined, undefined, undefined, undefined, { kind: "number", value: "5" },
        ]);
        expect(first.tables.get(prices)!.primaryKey).toEqual(["id"]);
        expect(notesOf(first).filter((note) => note.includes("is system-versioned"))).toHaveLength(mariaDb ? 1 : 0);
      }
    }, 120000);
  });
}
