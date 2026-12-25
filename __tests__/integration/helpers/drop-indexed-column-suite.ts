/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Dropping a column that an index uses, on every database, with
 * `synchronize: true` and with the statements `migrate:generate` writes.
 *
 * PostgreSQL drops the indexes of a column with it. SQLite refuses to drop a
 * column any index uses, and MariaDB one that is part of a unique index over
 * several columns (error 1072), so the column stayed on every boot. MySQL
 * goes on to enforce the shorter unique key, or fails on its duplicates.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, PrimaryGeneratedColumn, UniqueIndex } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./test-connection";

const TABLE = "dic_item";
const PARENT = "dic_parent";

export function defineDropIndexedColumnSuite(
  label: string,
  type: "mysql" | "postgres" | "sqlite",
  /** Read when a connection opens, so a suite can prepare its database first. */
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: a dropped column that an index uses`, () => {
    let dir: string;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);
    const ID = {
      mysql: "id int AUTO_INCREMENT PRIMARY KEY",
      postgres: "id serial PRIMARY KEY",
      sqlite: "id INTEGER PRIMARY KEY AUTOINCREMENT",
    }[type];

    async function connected<R>(
      synchronize: DatabaseClientOptions["synchronize"],
      entities: () => any[],
      use: (em: any) => Promise<R>,
    ): Promise<R> {
      const conn = await createTestConnection(
        { ...options(), synchronize, logging: false },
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
        let result: any;
        for (const statement of statements) result = await em.query(statement);
        return result;
      });

    /** Not `rejects.toThrow()`: under Jest a better-sqlite3 error need not be an `Error`. */
    const refused = (work: Promise<unknown>) =>
      work.then(
        () => false,
        () => true,
      );

    /** The entity, with the given int columns. */
    const item = (columns: string[], unique?: { columns: string[]; name: string }) => () => {
      class Item {
        id!: number;
      }
      PrimaryGeneratedColumn()(Item.prototype, "id");
      for (const name of columns) Column({ type: "int", nullable: true })(Item.prototype, name);
      if (unique) UniqueIndex(unique.columns, unique.name)(Item);
      Entity({ name: TABLE })(Item);
      return [Item];
    };

    /** Inserts a row and returns the names of its columns. */
    const columns = async (values = "DEFAULT") => {
      const rows = await run(
        type === "sqlite" && values === "DEFAULT"
          ? `INSERT INTO ${TABLE} DEFAULT VALUES`
          : `INSERT INTO ${TABLE} (id) VALUES (${values})`,
        `SELECT * FROM ${TABLE}`,
      );
      return Object.keys(rows[0]).sort();
    };

    const indexes = async (): Promise<string[]> => {
      const rows = await run(
        {
          mysql: `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${TABLE}' AND INDEX_NAME <> 'PRIMARY'`,
          postgres: `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = '${TABLE}' AND indexname <> '${TABLE}_pkey'`,
          sqlite: `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${TABLE}' AND sql IS NOT NULL`,
        }[type],
      );
      return rows.map((row: any) => row.name).sort();
    };

    /** What a boot logs about the table. */
    const boot = async (
      synchronize: DatabaseClientOptions["synchronize"],
      entities: () => any[],
    ): Promise<string[]> => {
      const lines: string[] = [];
      Logger.reset();
      Logger.setOutput((line) => lines.push(line));
      try {
        await connected(synchronize, entities, async () => undefined);
      } finally {
        Logger.reset();
      }
      return lines.filter((line) => line.includes(TABLE) && /drop/i.test(line));
    };

    const clear = () => run(`DROP TABLE IF EXISTS ${TABLE}`, `DROP TABLE IF EXISTS ${PARENT}`);

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-dic-"));
      await clear();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await clear();
    }, 30000);

    const ways: Array<[string, (entities: () => any[]) => Promise<void>]> = [
      ["synchronize", async (entities) => void (await boot(true, entities))],
      [
        "migrate:generate, drops uncommented",
        async (entities) => {
          resetMetadata();
          const cli = new MigrationCli([], {
            ...options(),
            entities: entities(),
            synchronize: false,
            logging: false,
          } as any);
          await cli.connect();
          cli.setGenerateOptions({ outputDir: dir });
          let sql: { up: string[] };
          try {
            sql = ((await cli.execute("migrate:generate")) as any).sql;
          } finally {
            await cli.close();
          }
          const [file] = fs.readdirSync(dir);
          const drops = [
            ...fs
              .readFileSync(path.join(dir, file), "utf8")
              .matchAll(/\/\/ await query\((.+)\); \/\/ DANGEROUS/g),
          ].map(([, literal]) => new Function(`return ${literal}`)() as string);
          expect(drops.length).toBeGreaterThan(0);
          await run(...sql.up, ...drops);
        },
      ],
    ];

    describe.each(ways)("%s", (way, change) => {
      it("drops a column of a unique index over several columns", async () => {
        await run(
          `CREATE TABLE ${TABLE} (${ID}, a int, b int)`,
          `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
          // Unique together, not by themselves.
          `INSERT INTO ${TABLE} (a, b) VALUES (1, 1), (1, 2)`,
        );
        await change(item(["a"]));
        expect(await columns()).toEqual(["a", "id"]);
        expect(await indexes()).toEqual([]);
      }, 60000);

      it("drops every column of a unique index", async () => {
        await run(
          `CREATE TABLE ${TABLE} (${ID}, a int, b int, c int)`,
          `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
        );
        await change(item(["c"]));
        expect(await columns()).toEqual(["c", "id"]);
        expect(await indexes()).toEqual([]);
      }, 60000);

      it("drops a column of other indexes", async () => {
        await run(
          `CREATE TABLE ${TABLE} (${ID}, a int, b int, ${q("desc")} int)`,
          `CREATE INDEX dic_b ON ${TABLE} (b)`,
          `CREATE INDEX dic_ab ON ${TABLE} (a, b)`,
          `CREATE INDEX dic_a ON ${TABLE} (a DESC)`,
        );
        await change(item(["a"]));
        expect(await columns()).toEqual(["a", "id"]);
        // MySQL takes the column out of an index and keeps the rest of it.
        expect(await indexes()).toEqual(type === "mysql" ? ["dic_a", "dic_ab"] : ["dic_a"]);
      }, 60000);

      it("drops a column that shares an index with one that cannot go", async () => {
        await run(
          `CREATE TABLE ${PARENT} (id int PRIMARY KEY)`,
          `CREATE TABLE ${TABLE} (${ID}, a int, b int, c int, CONSTRAINT dic_fk FOREIGN KEY (a) REFERENCES ${PARENT} (id))`,
          `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
        );
        // PostgreSQL drops the constraint with the column.
        const all = change(item(["c"]));
        if (way === "synchronize" || type === "postgres") await all;
        else expect(await refused(all)).toBe(true);
        expect(await columns()).toEqual(type === "postgres" ? ["c", "id"] : ["a", "c", "id"]);
        expect(await indexes()).toEqual(type === "mysql" ? ["dic_fk"] : []);
      }, 60000);

      if (type !== "sqlite") {
        it("keeps an index for a foreign key that used the dropped one", async () => {
          await run(
            `CREATE TABLE ${PARENT} (id int PRIMARY KEY)`,
            `CREATE TABLE ${TABLE} (${ID}, a int, b int, CONSTRAINT dic_fk FOREIGN KEY (a) REFERENCES ${PARENT} (id))`,
            `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
          );
          await change(item(["a"]));
          expect(await columns()).toEqual(["a", "id"]);
          expect(await indexes()).toEqual(type === "mysql" ? ["dic_fk"] : []);
          expect(await refused(run(`INSERT INTO ${TABLE} (a) VALUES (9)`))).toBe(true);
        }, 60000);

        it("keeps one when both indexes the foreign key could use are dropped", async () => {
          await run(
            `CREATE TABLE ${PARENT} (id int PRIMARY KEY)`,
            `CREATE TABLE ${TABLE} (${ID}, a int, b int, c int, CONSTRAINT dic_fk FOREIGN KEY (a) REFERENCES ${PARENT} (id))`,
            // The first has the name the naming strategy gives it, so that a
            // migration drops it ahead of the columns.
            `CREATE UNIQUE INDEX uq_${TABLE}_a_b ON ${TABLE} (a, b)`,
            `CREATE UNIQUE INDEX dic_ac ON ${TABLE} (a, c)`,
          );
          await change(item(["a"]));
          expect(await columns()).toEqual(["a", "id"]);
          expect(await indexes()).toEqual(type === "mysql" ? ["dic_fk"] : []);
        }, 60000);
      } else {
        it("drops a column that a condition or an expression of an index names", async () => {
          await run(
            `CREATE TABLE ${TABLE} (${ID}, a int, b int, text int)`,
            `CREATE INDEX dic_where ON ${TABLE} (a) WHERE "b" IS NOT NULL`,
            `CREATE INDEX dic_expr ON ${TABLE} (abs(b))`,
            `CREATE INDEX "b" ON ${TABLE} (a) WHERE a <> 'b'`,
            `CREATE INDEX dic_cast ON ${TABLE} (CAST(a AS text))`,
          );
          await change(item(["a"]));
          expect(await columns()).toEqual(["a", "id"]);
          expect(await indexes()).toEqual(["b", "dic_cast"]);
        }, 60000);
      }
    });

    it("creates the index an entity declares under the same name", async () => {
      await run(
        `CREATE TABLE ${TABLE} (${ID}, a int, b int)`,
        `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
      );
      await boot(true, item(["a"], { columns: ["a"], name: "dic_ab" }));
      expect(await indexes()).toEqual(["dic_ab"]);
      await run(`INSERT INTO ${TABLE} (a) VALUES (1)`);
      expect(await refused(run(`INSERT INTO ${TABLE} (a) VALUES (1)`))).toBe(true);
    }, 60000);

    it("logs the statements in dry-run and safe mode, and runs none", async () => {
      await run(
        `CREATE TABLE ${TABLE} (${ID}, a int, b int)`,
        `CREATE UNIQUE INDEX dic_ab ON ${TABLE} (a, b)`,
      );
      const statements = {
        mysql: [`ALTER TABLE ${TABLE} DROP INDEX dic_ab, DROP COLUMN b`],
        postgres: [`ALTER TABLE ${TABLE} DROP COLUMN b`],
        sqlite: [`DROP INDEX dic_ab`, `ALTER TABLE ${TABLE} DROP COLUMN b`],
      }[type];

      const dryRun = (await boot("dry-run", item(["a"]))).join("\n");
      expect(dryRun).toContain(`[dry-run] ${statements[statements.length - 1]}`);
      const safe = (await boot({ mode: "safe", logDDL: true }, item(["a"]))).join("\n");
      expect(safe).toContain(`[skipped: safe mode] ${statements.join("; ")}`);

      expect(await columns()).toEqual(["a", "b", "id"]);
      expect(await indexes()).toEqual(["dic_ab"]);
    }, 60000);

    if (type === "sqlite") {
      it("drops a column whose index was to go with one that failed", async () => {
        await run(
          `CREATE TABLE ${TABLE} (${ID}, a int, b int, c int)`,
          `CREATE INDEX dic_ab ON ${TABLE} (a, b)`,
          // Nothing the diff reads says that a trigger holds the column.
          `CREATE TRIGGER dic_trigger AFTER INSERT ON ${TABLE} WHEN NEW.a > 0 BEGIN SELECT 1; END`,
        );
        const lines = (await boot(true, item(["c"]))).join("\n");
        expect(lines).toContain(`Failed to drop column ${TABLE}.a`);
        expect(await columns()).toEqual(["a", "c", "id"]);
        expect(await indexes()).toEqual([]);
      }, 60000);

      it("keeps the indexes of a column that cannot be dropped", async () => {
        await run(
          `CREATE TABLE ${TABLE} (${ID}, a int, b int, UNIQUE (a, b))`,
          `CREATE INDEX dic_b ON ${TABLE} (b)`,
        );
        const lines = (await boot(true, item(["a"]))).join("\n");
        expect(lines).toContain(`Failed to drop column ${TABLE}.b`);
        expect(await columns()).toEqual(["a", "b", "id"]);
        expect(await indexes()).toEqual(["dic_b"]);
      }, 60000);
    }
  });
}
