/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Introspection echo on PostgreSQL and MySQL / MariaDB: table → entity → table.
 *
 * A schema is created with plain DDL, read into the schema IR, and turned into
 * entities (both notations). The generated files are type checked, the tables
 * dropped, and `synchronize` recreates them from the loaded entities. The
 * recreated schema is read into the IR again and must equal the first reading
 * — types, nullability, defaults, identity, keys, referential actions and
 * indexes — and generating from it must reproduce the first files byte for
 * byte.
 *
 * Every catalog statement the readers run is exercised against a real server
 * here; the unit tests only pin how their answers are read.
 *
 * Runs only under INTEGRATION_TEST=true; individual drivers can be disabled
 * with INTEGRATION_TEST_MYSQL=false / INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseClient } from "../../src/DatabaseClient";
import { ENTITY_TOKEN } from "../../src/decorators/Entity";
import { MANY_TO_ONE_TOKEN } from "../../src/decorators/ManyToOne";
import type { EntityCodeStyle } from "../../src/introspection/EntityCodeBuilder";
import {
  GeneratedEntity,
  IntrospectionGenerator,
} from "../../src/introspection/IntrospectionGenerator";
import type { SchemaIR, TableIR } from "../../src/introspection/SchemaIR";
import {
  loadGenerated,
  SRC_INDEX,
  typeCheck,
  writeGenerated,
} from "../helpers/generatedEntities";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { createTestConnection } from "./helpers/test-connection";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

const P = `ie${Date.now().toString().slice(-6)}_`;
const TABLES = [
  `${P}users`,
  `${P}posts`,
  `${P}post_tags`,
  `${P}store_orders`,
  `${P}order_items`,
  `${P}shipments`,
  `${P}countries`,
  `${P}cities`,
  `${P}streets`,
  `${P}twins`,
  `${P}tag_links`,
];

function sourceDdl(type: TestDriverConfig["type"]): string[] {
  if (type === "postgres") {
    return [
      `CREATE TYPE "${P}status" AS ENUM ('draft', 'live', 'it''s')`,
      `CREATE TABLE "${P}users" (
         id SERIAL PRIMARY KEY,
         email VARCHAR(255) NOT NULL,
         nickname VARCHAR(50),
         age INTEGER NOT NULL DEFAULT 0,
         balance NUMERIC(12,2) NOT NULL DEFAULT 0,
         score REAL,
         bio TEXT,
         avatar BYTEA,
         is_admin BOOLEAN NOT NULL DEFAULT false,
         meta JSONB NOT NULL DEFAULT '{}',
         scores INTEGER[] NOT NULL,
         labels VARCHAR(20)[],
         status "${P}status" NOT NULL DEFAULT 'draft',
         uid UUID,
         code CHAR(8),
         label VARCHAR(20) NOT NULL DEFAULT 'it''s n/a',
         born_on DATE,
         seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
         created_at TIMESTAMPTZ NOT NULL,
         deleted_at TIMESTAMP
       )`,
      `CREATE UNIQUE INDEX "${P}uq_users_email" ON "${P}users" (email)`,
      `CREATE INDEX "${P}idx_users_nick" ON "${P}users" (nickname)`,
      `CREATE TABLE "${P}posts" (
         id BIGSERIAL PRIMARY KEY,
         author_id INTEGER NOT NULL REFERENCES "${P}users"(id) ON DELETE CASCADE,
         reviewer_id INTEGER REFERENCES "${P}users"(id) ON DELETE SET NULL ON UPDATE CASCADE,
         title VARCHAR(200) NOT NULL,
         views INTEGER NOT NULL DEFAULT 0
       )`,
      // PostgreSQL does not index a foreign key by itself: this one is the schema's.
      `CREATE INDEX "${P}idx_posts_author" ON "${P}posts" (author_id)`,
      `CREATE UNIQUE INDEX "${P}uq_posts_author_title" ON "${P}posts" (author_id, title)`,
      `CREATE TABLE "${P}post_tags" (
         post_id BIGINT NOT NULL REFERENCES "${P}posts"(id),
         tag VARCHAR(30) NOT NULL,
         PRIMARY KEY (post_id, tag)
       )`,
      `CREATE TABLE "${P}store_orders" (
         store_code VARCHAR(8) NOT NULL,
         order_no INTEGER NOT NULL,
         title VARCHAR(40) NOT NULL,
         PRIMARY KEY (store_code, order_no)
       )`,
      // A foreign key over two columns that are also part of the primary key.
      `CREATE TABLE "${P}order_items" (
         store_code VARCHAR(8) NOT NULL,
         order_no INTEGER NOT NULL,
         line_no INTEGER NOT NULL,
         sku VARCHAR(40) NOT NULL,
         PRIMARY KEY (store_code, order_no, line_no),
         FOREIGN KEY (store_code, order_no) REFERENCES "${P}store_orders"(store_code, order_no) ON DELETE CASCADE
       )`,
      // A foreign key over two columns of its own.
      `CREATE TABLE "${P}shipments" (
         id SERIAL PRIMARY KEY,
         carrier VARCHAR(40) NOT NULL,
         order_store_code VARCHAR(8) NOT NULL,
         order_order_no INTEGER,
         FOREIGN KEY (order_store_code, order_order_no) REFERENCES "${P}store_orders"(store_code, order_no)
       )`,
      // Foreign keys to columns that are not the primary key.
      `CREATE TABLE "${P}countries" (
         id SERIAL PRIMARY KEY,
         code VARCHAR(2) NOT NULL,
         uid UUID NOT NULL,
         area NUMERIC(20,4) NOT NULL,
         status "${P}status" NOT NULL
       )`,
      `CREATE UNIQUE INDEX "${P}uq_countries_code" ON "${P}countries" (code)`,
      `CREATE UNIQUE INDEX "${P}uq_countries_uid" ON "${P}countries" (uid)`,
      `CREATE UNIQUE INDEX "${P}uq_countries_area" ON "${P}countries" (area)`,
      `CREATE UNIQUE INDEX "${P}uq_countries_status" ON "${P}countries" (status)`,
      `CREATE TABLE "${P}cities" (
         id SERIAL PRIMARY KEY,
         country_code VARCHAR(2) NOT NULL REFERENCES "${P}countries"(code) ON DELETE CASCADE,
         country_status "${P}status" DEFAULT 'live' REFERENCES "${P}countries"(status),
         zip VARCHAR(5) NOT NULL,
         country_uid UUID REFERENCES "${P}countries"(uid),
         country_area NUMERIC(20,4) REFERENCES "${P}countries"(area),
         twin_zip VARCHAR(5)
       )`,
      `CREATE UNIQUE INDEX "${P}uq_cities_country" ON "${P}cities" (country_code)`,
      `CREATE UNIQUE INDEX "${P}uq_cities_zip" ON "${P}cities" (zip)`,
      `ALTER TABLE "${P}cities" ADD FOREIGN KEY (twin_zip) REFERENCES "${P}cities"(zip)`,
      // References a column that is a foreign key itself.
      `CREATE TABLE "${P}streets" (
         id SERIAL PRIMARY KEY,
         city_country_code VARCHAR(2) NOT NULL REFERENCES "${P}cities"(country_code)
       )`,
      // The primary key names its columns in another order than the table, and
      // an index holds them the other way around.
      `CREATE TABLE "${P}tag_links" (
         tag_id INTEGER NOT NULL REFERENCES "${P}countries"(id),
         link_id INTEGER NOT NULL REFERENCES "${P}streets"(id),
         weight INTEGER,
         PRIMARY KEY (link_id, tag_id)
       )`,
      `CREATE INDEX "${P}idx_tag_links_reverse" ON "${P}tag_links" (tag_id, link_id)`,
      // Join columns named like their properties.
      `CREATE TABLE "${P}twins" (
         id SERIAL PRIMARY KEY,
         status "${P}status" REFERENCES "${P}countries"(status),
         "cityZip" VARCHAR(5) NOT NULL REFERENCES "${P}cities"(zip),
         other_zip VARCHAR(5)
       )`,
      `CREATE UNIQUE INDEX "${P}uq_twins_zip" ON "${P}twins" ("cityZip")`,
      `ALTER TABLE "${P}twins" ADD FOREIGN KEY (other_zip) REFERENCES "${P}twins"("cityZip")`,
    ];
  }
  return [
    `CREATE TABLE \`${P}users\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       email VARCHAR(255) NOT NULL,
       nickname VARCHAR(50) NULL,
       age INT NOT NULL DEFAULT 0,
       balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
       score FLOAT NULL,
       bio TEXT NULL,
       avatar BLOB NULL,
       is_admin TINYINT(1) NOT NULL DEFAULT 0,
       meta JSON NULL,
       status ENUM('draft','live','it''s') NOT NULL DEFAULT 'draft',
       code CHAR(8) NULL,
       label VARCHAR(20) NOT NULL DEFAULT 'it''s n/a',
       born_on DATE NULL,
       seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       created_at DATETIME NOT NULL,
       deleted_at DATETIME NULL,
       UNIQUE KEY \`${P}uq_users_email\` (email),
       KEY \`${P}idx_users_nick\` (nickname)
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}posts\` (
       id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       author_id INT NOT NULL,
       reviewer_id INT NULL,
       title VARCHAR(200) NOT NULL,
       views INT NOT NULL DEFAULT 0,
       UNIQUE KEY \`${P}uq_posts_author_title\` (author_id, title),
       CONSTRAINT \`${P}fk_posts_author\` FOREIGN KEY (author_id) REFERENCES \`${P}users\` (id) ON DELETE CASCADE,
       CONSTRAINT \`${P}fk_posts_reviewer\` FOREIGN KEY (reviewer_id) REFERENCES \`${P}users\` (id) ON DELETE SET NULL ON UPDATE CASCADE
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}post_tags\` (
       post_id BIGINT NOT NULL,
       tag VARCHAR(30) NOT NULL,
       PRIMARY KEY (post_id, tag),
       CONSTRAINT \`${P}fk_tags_post\` FOREIGN KEY (post_id) REFERENCES \`${P}posts\` (id)
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}store_orders\` (
       store_code VARCHAR(8) NOT NULL,
       order_no INT NOT NULL,
       title VARCHAR(40) NOT NULL,
       PRIMARY KEY (store_code, order_no)
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}order_items\` (
       store_code VARCHAR(8) NOT NULL,
       order_no INT NOT NULL,
       line_no INT NOT NULL,
       sku VARCHAR(40) NOT NULL,
       PRIMARY KEY (store_code, order_no, line_no),
       CONSTRAINT \`${P}fk_items_order\` FOREIGN KEY (store_code, order_no) REFERENCES \`${P}store_orders\` (store_code, order_no) ON DELETE CASCADE
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}shipments\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       carrier VARCHAR(40) NOT NULL,
       order_store_code VARCHAR(8) NOT NULL,
       order_order_no INT NULL,
       CONSTRAINT \`${P}fk_shipments_order\` FOREIGN KEY (order_store_code, order_order_no) REFERENCES \`${P}store_orders\` (store_code, order_no)
     ) ENGINE=InnoDB`,
    // Foreign keys to columns that are not the primary key.
    `CREATE TABLE \`${P}countries\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       code VARCHAR(2) NOT NULL,
       area DECIMAL(20,4) NOT NULL,
       status ENUM('draft','live') NOT NULL,
       UNIQUE KEY \`${P}uq_countries_code\` (code),
       UNIQUE KEY \`${P}uq_countries_area\` (area),
       UNIQUE KEY \`${P}uq_countries_status\` (status)
     ) ENGINE=InnoDB`,
    `CREATE TABLE \`${P}cities\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       country_code VARCHAR(2) NOT NULL,
       country_status ENUM('draft','live') NULL DEFAULT 'live',
       zip VARCHAR(5) NOT NULL,
       country_area DECIMAL(20,4) NULL,
       twin_zip VARCHAR(5) NULL,
       UNIQUE KEY \`${P}uq_cities_country\` (country_code),
       UNIQUE KEY \`${P}uq_cities_zip\` (zip),
       CONSTRAINT \`${P}fk_cities_code\` FOREIGN KEY (country_code) REFERENCES \`${P}countries\` (code) ON DELETE CASCADE,
       CONSTRAINT \`${P}fk_cities_area\` FOREIGN KEY (country_area) REFERENCES \`${P}countries\` (area),
       CONSTRAINT \`${P}fk_cities_status\` FOREIGN KEY (country_status) REFERENCES \`${P}countries\` (status),
       CONSTRAINT \`${P}fk_cities_twin\` FOREIGN KEY (twin_zip) REFERENCES \`${P}cities\` (zip)
     ) ENGINE=InnoDB`,
    // References a column that is a foreign key itself.
    `CREATE TABLE \`${P}streets\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       city_country_code VARCHAR(2) NOT NULL,
       CONSTRAINT \`${P}fk_streets_city\` FOREIGN KEY (city_country_code) REFERENCES \`${P}cities\` (country_code)
     ) ENGINE=InnoDB`,
    // The primary key names its columns in another order than the table, and
    // an index holds them the other way around.
    `CREATE TABLE \`${P}tag_links\` (
       tag_id INT NOT NULL,
       link_id INT NOT NULL,
       weight INT,
       PRIMARY KEY (link_id, tag_id),
       KEY \`${P}idx_tag_links_reverse\` (tag_id, link_id),
       CONSTRAINT \`${P}fk_links_tag\` FOREIGN KEY (tag_id) REFERENCES \`${P}countries\` (id),
       CONSTRAINT \`${P}fk_links_link\` FOREIGN KEY (link_id) REFERENCES \`${P}streets\` (id)
     ) ENGINE=InnoDB`,
    // Join columns named like their properties.
    `CREATE TABLE \`${P}twins\` (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       status ENUM('draft','live') NULL,
       cityZip VARCHAR(5) NOT NULL,
       other_zip VARCHAR(5) NULL,
       UNIQUE KEY \`${P}uq_twins_zip\` (cityZip),
       CONSTRAINT \`${P}fk_twins_status\` FOREIGN KEY (status) REFERENCES \`${P}countries\` (status),
       CONSTRAINT \`${P}fk_twins_zip\` FOREIGN KEY (cityZip) REFERENCES \`${P}cities\` (zip),
       CONSTRAINT \`${P}fk_twins_other\` FOREIGN KEY (other_zip) REFERENCES \`${P}twins\` (cityZip)
     ) ENGINE=InnoDB`,
  ];
}

function dropDdl(type: TestDriverConfig["type"]): string[] {
  const tables = [...TABLES].reverse();
  return type === "postgres"
    ? [
        ...tables.map((t) => `DROP TABLE IF EXISTS "${t}" CASCADE`),
        `DROP TYPE IF EXISTS "${P}status"`,
      ]
    : tables.map((t) => `DROP TABLE IF EXISTS \`${t}\``);
}

/**
 * The IR without what the schema author does not choose: constraint and index
 * names, and the catalog's raw spellings. On MySQL an index InnoDB made for a
 * foreign key by itself is the engine's, whichever order the keys were created in.
 *
 * Column order is not compared: this ORM creates a relation's join column
 * after the table's other columns, wherever the entity declares it.
 */
function comparable(ir: SchemaIR, engineIndexesForForeignKeys: boolean) {
  const sameList = (a: string[], b: string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  return ir.tables.map((table: TableIR) => ({
    name: table.name,
    primaryKey: table.primaryKey,
    columns: table.columns
      .map((c) => ({
        name: c.name,
        type: c.type,
        nullable: table.primaryKey.includes(c.name) ? false : c.nullable,
        default: c.default?.kind === "null" ? undefined : c.default,
        identity: c.identity,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    foreignKeys: table.foreignKeys
      .map((fk) => ({
        columns: fk.columns,
        referencedTable: fk.referencedTable,
        referencedColumns: fk.referencedColumns,
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
      }))
      .sort((a, b) => a.columns.join().localeCompare(b.columns.join())),
    indexes: table.indexes
      .filter(
        (idx) =>
          !(
            engineIndexesForForeignKeys &&
            !idx.unique &&
            table.foreignKeys.some((fk) => sameList(fk.columns, idx.columns))
          ),
      )
      .map((idx) => ({ unique: idx.unique, columns: idx.columns, unsupported: idx.unsupported }))
      .sort((a, b) => a.columns.join().localeCompare(b.columns.join())),
  }));
}

describe.each(drivers)(
  "[Integration][$label] introspection echo (table → entity → table)",
  ({ type, options }: TestDriverConfig) => {
    let tempDir: string;

    beforeAll(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "stg-echo-dual-"));
    });

    afterAll(async () => {
      await withConnection(async (query) => {
        for (const statement of dropDdl(type)) await query(statement);
      }).catch(() => {});
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }, 60000);

    /** Runs `fn` on a fresh connection, synchronizing `entities` first when given. */
    async function withConnection<T>(
      fn: (query: (q: any) => Promise<any>, conn: any) => Promise<T>,
      entities?: () => any[],
    ): Promise<T> {
      const conn = await createTestConnection(
        { ...options, synchronize: !!entities, logging: false },
        () => ({ entities: entities ? entities() : [] }),
      );
      try {
        const connector = DatabaseClient.getInstance().getConnection();
        return await fn((q) => connector.query(q), conn);
      } finally {
        await conn.cleanup();
      }
    }

    /** A foreign key column declared besides its relation reads and writes as any other. */
    async function saveAndRead(_query: unknown, { em, options: { entities } }: any): Promise<void> {
      const [Country, City, Twin] = ["countries", "cities", "twins"].map((table) =>
        entities.find((entity: any) => Reflect.getMetadata(ENTITY_TOKEN, entity)?.name === `${P}${table}`),
      );
      const uid = type === "postgres" ? { uid: "0190a5d0-0000-7000-8000-000000000001" } : {};
      await em.save(Country, { code: "KR", area: "1.5", status: "live", ...uid });
      await em.save(City, { zip: "1", countryCode: "KR", countryStatus: "live" });
      const read = () => em.findOne(City, { where: { zip: "1" } });
      const city = await read();
      expect(city).toMatchObject({ countryCode: "KR", countryStatus: "live" });
      city.countryStatus = null;
      await em.save(City, city);
      expect(await read()).toMatchObject({ countryCode: "KR", countryStatus: null });

      await em.save(Twin, { cityZip: "1", status: "live" });
      const where = { cityZip: "1" };
      const twin = await em.findOne(Twin, { where });
      expect(twin).toMatchObject({ cityZip: "1", status: "live" });
      twin.status = null;
      await em.save(Twin, twin);
      // The column takes the usual name of the relation, which is named after its class.
      const manyToOne: any[] = Reflect.getMetadata(MANY_TO_ONE_TOKEN, Twin);
      const { columnName: relation } = manyToOne.find((rel) => rel.getMappingEntity() === City);
      expect(relation).not.toMatch(/^cityZip/);
      expect(await em.findOne(Twin, { where, relations: [relation] })).toMatchObject({
        cityZip: "1",
        status: null,
        [relation]: { id: city.id },
      });
    }

    async function introspect(
      style: EntityCodeStyle,
    ): Promise<{ ir: SchemaIR; entities: GeneratedEntity[] }> {
      return withConnection(async (query) => {
        const generator = new IntrospectionGenerator(query, type, {
          includeTables: TABLES,
          codeBuilderOptions: { importPath: SRC_INDEX, style },
        });
        return { ir: await generator.readSchema(), entities: await generator.generate() };
      });
    }

    it.each<EntityCodeStyle>(["decorator", "code-first"])(
      "%s: recreates the schema it read, then stops moving",
      async (style) => {
        await withConnection(async (query) => {
          for (const statement of dropDdl(type)) await query(statement);
          for (const statement of sourceDdl(type)) await query(statement);
        });

        const first = await introspect(style);
        expect(first.ir.tables.map((t) => t.name).sort()).toEqual([...TABLES].sort());

        // The comparison below would pass if both readings were equally
        // wrong, so the first one is pinned where the dialects differ most.
        const table = (name: string) => first.ir.tables.find((t) => t.name === `${P}${name}`)!;
        const col = (name: string) => table("users").columns.find((c) => c.name === name)!;
        expect(col("meta").type).toEqual({ kind: "json", binary: type === "postgres" });
        expect(col("is_admin").type).toEqual({ kind: "boolean" });
        expect(col("status").type).toMatchObject({ kind: "enum", values: ["draft", "live", "it's"] });
        expect(col("label").default).toEqual({ kind: "string", value: "it's n/a" });
        expect(col("seen_at").default).toEqual({ kind: "expression", sql: "CURRENT_TIMESTAMP" });
        expect(col("id").identity).toBe(true);
        expect(table("posts").foreignKeys.map((fk) => [fk.columns, fk.onDelete, fk.onUpdate]).sort()).toEqual([
          [["author_id"], "CASCADE", "NO ACTION"],
          [["reviewer_id"], "SET NULL", "CASCADE"],
        ]);
        expect(table("post_tags").primaryKey).toEqual(["post_id", "tag"]);
        expect(table("tag_links").primaryKey).toEqual(["link_id", "tag_id"]);
        expect(table("tag_links").indexes.map((idx) => idx.columns)).toEqual([["tag_id", "link_id"]]);
        // Nothing in this schema is beyond the ORM, so nothing is flagged.
        expect(first.entities.flatMap((e) => e.notes)).toEqual([]);

        const files = new Map(first.entities.map((e) => [e.fileName, e.code]));
        const paths = await writeGenerated(join(tempDir, `${type}-${style}`), files);
        expect(typeCheck(paths)).toEqual([]);

        await withConnection(async (query) => {
          for (const statement of dropDdl(type)) await query(statement);
        });
        await withConnection(saveAndRead, () => loadGenerated(paths));

        const second = await introspect(style);
        const innoDb = type === "mysql";
        expect(comparable(second.ir, innoDb)).toEqual(comparable(first.ir, innoDb));
        expect(new Map(second.entities.map((e) => [e.fileName, e.code]))).toEqual(files);
      },
      180000,
    );

    /** MySQL's catalog escapes the quotes of an expression, and a decimal has more digits than a JS number. */
    it("recreates defaults with a string in an expression or many digits", async () => {
      const pg = type === "postgres";
      const name = `${P}defaults`;
      const q = pg ? `"${name}"` : `\`${name}\``;
      const drop = (query: (q: any) => Promise<any>) => query(`DROP TABLE IF EXISTS ${q}`);
      const defaults = async (query: (q: any) => Promise<any>) => {
        await query(`INSERT INTO ${q} (id) VALUES (1)`);
        const rows = await query(`SELECT label, CAST(rate AS CHAR(40)) AS rate FROM ${q}`);
        const [row] = Array.isArray(rows) ? rows : rows.results;
        return { label: row.label, rate: row.rate.trim() };
      };
      try {
        const { entities, stored } = await withConnection(async (query) => {
          await drop(query);
          await query(
            `CREATE TABLE ${q} (
               id INT PRIMARY KEY,
               label VARCHAR(40) DEFAULT (concat('a', 'it''s', 'b')),
               rate DECIMAL(30,10) NOT NULL DEFAULT 12345678901234.5678901234,
               slug VARCHAR(60) GENERATED ALWAYS AS (${pg ? "label || '-x'" : "concat(label, '-x')"}) STORED
             )`,
          );
          const generator = new IntrospectionGenerator(query, type, {
            includeTables: [name],
            codeBuilderOptions: { importPath: SRC_INDEX },
          });
          return { entities: await generator.generate(), stored: await defaults(query) };
        });
        expect(stored).toEqual({ label: "ait'sb", rate: "12345678901234.5678901234" });

        // The only note is on the generated column, with the expression as SQL.
        expect(entities[0].notes).toEqual([expect.stringMatching(/^slug: .*'-x'/)]);
        expect(entities[0].notes[0]).not.toContain("\\");

        const paths = await writeGenerated(join(tempDir, `${type}-defaults`), new Map(entities.map((e) => [e.fileName, e.code])));
        expect(typeCheck(paths)).toEqual([]);
        await withConnection(drop);
        expect(await withConnection(defaults, () => loadGenerated(paths))).toEqual(stored);
      } finally {
        await withConnection(drop);
      }
    }, 60000);

    /** What an entity has no option for is named in the file instead of being left out unseen. */
    it("notes the constraints and clauses it does not declare", async () => {
      const pg = type === "postgres";
      const q = (name: string) => (pg ? `"${P}${name}"` : `\`${P}${name}\``);
      const tables = ["rule_owners", "rules"];
      const drop = async (query: (q: any) => Promise<any>) => {
        for (const table of [...tables].reverse()) await query(`DROP TABLE IF EXISTS ${q(table)}`);
      };
      try {
        const entities = await withConnection(async (query) => {
          await drop(query);
          await query(`CREATE TABLE ${q("rule_owners")} (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL, PRIMARY KEY (a, b) ${pg ? "INCLUDE (c)" : ""})`);
          await query(
            `CREATE TABLE ${q("rules")} (
               id INT PRIMARY KEY,
               low INT,
               high INT,
               state VARCHAR(10),
               code VARCHAR(10) ${pg ? 'COLLATE "C"' : "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"},
               meta ${pg ? "JSONB" : "JSON"},
               ${pg ? "slot INT, span int4range, one INT, late INT, live BOOLEAN," : ""}
               owner_a INT,
               owner_b INT,
               CONSTRAINT ${q("low_high")} CHECK (low < high),
               CONSTRAINT ${q("state_known")} CHECK (state <> 'live')
               ${pg ? `, CONSTRAINT ${q("one_null")} UNIQUE NULLS NOT DISTINCT (one)` : ""}
               ${pg ? `, CONSTRAINT ${q("slot_later")} UNIQUE (slot) DEFERRABLE` : ""}
               ${pg ? `, CONSTRAINT ${q("late_later")} UNIQUE (late) DEFERRABLE INITIALLY DEFERRED` : ""}
               ${pg ? `, CONSTRAINT ${q("span_apart")} EXCLUDE USING gist (span WITH &&)` : ""}
               , CONSTRAINT ${q("fk_rule_owner")} FOREIGN KEY (owner_a, owner_b)
                 REFERENCES ${q("rule_owners")} (a, b) ${pg ? "MATCH FULL DEFERRABLE INITIALLY DEFERRED" : ""}
             )`,
          );
          if (pg) {
            await query(`CREATE UNIQUE INDEX ${q("one_live")} ON ${q("rules")} (one) NULLS NOT DISTINCT WHERE live`);
          }
          return new IntrospectionGenerator(query, type, {
            includeTables: tables.map((table) => `${P}${table}`),
            codeBuilderOptions: { importPath: SRC_INDEX },
          }).generate();
        });

        const rules = entities.find((e) => e.tableName === `${P}rules`)!;
        const notesOn = (word: string) => rules.notes.filter((note) => note.includes(word));
        expect(notesOn("low_high")).toEqual([expect.stringMatching(/is not declared: CHECK \([`"]?low[`"]? < [`"]?high[`"]?\)\./)]);
        expect(notesOn("state_known")).toEqual([expect.stringContaining("'live'")]);
        expect(notesOn("COLLATE")).toEqual([`code: COLLATE ${pg ? '"C"' : "utf8mb4_bin"} is not declared — there is no column option for it.`]);
        // MariaDB keeps a json_valid() CHECK for a JSON column, which its type declares.
        expect(notesOn("meta")).toEqual([]);
        if (pg) {
          expect(notesOn("one_null")).toEqual([expect.stringContaining("without NULLS NOT DISTINCT:")]);
          expect(notesOn("one_live")).toEqual([expect.stringContaining("partial index WHERE live; NULLS NOT DISTINCT")]);
          expect(notesOn("slot_later")).toEqual([expect.stringContaining("without DEFERRABLE:")]);
          expect(notesOn("late_later")).toEqual([expect.stringContaining("without DEFERRABLE INITIALLY DEFERRED:")]);
          expect(notesOn("span_apart")).toEqual([expect.stringContaining("EXCLUDE USING gist (span WITH &&)")]);
          expect(notesOn("a relation has no option")).toEqual([
            expect.stringContaining("MATCH FULL"),
            expect.stringContaining("DEFERRABLE INITIALLY DEFERRED"),
          ]);
        }
        // The columns of INCLUDE are not part of the key.
        const owner = entities.find((e) => e.tableName === `${P}rule_owners`)!;
        expect(owner.code.match(/@PrimaryColumn/g)).toHaveLength(2);

        const [file] = await writeGenerated(join(tempDir, `${type}-rules`), new Map(entities.map((e) => [e.fileName, e.code])));
        expect(typeCheck([file])).toEqual([]);
        for (const note of rules.notes) expect(rules.code).toContain(note.replace(/^\w+: /, ""));
      } finally {
        await withConnection(drop);
      }
    }, 60000);
  },
);
