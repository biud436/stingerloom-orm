/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Changing one part of a column leaves the rest of it as the database has it,
 * against real servers, with `synchronize: true` and with a migration that
 * `migrate:generate` writes.
 *
 * MySQL's MODIFY COLUMN replaces the whole definition. A nullability change
 * used to give the column its declared type again, which rounded the values
 * of a `decimal(20,6)` declared as `decimal`, and removed the collation, the
 * comment and `ON UPDATE`. A type change removed AUTO_INCREMENT from a key.
 *
 * Runs only under INTEGRATION_TEST=true; individual drivers can be disabled
 * with INTEGRATION_TEST_MYSQL=false / INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, PrimaryGeneratedColumn } from "../../src";
import type { ColumnOption } from "../../src/decorators/Column";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];
const TABLE = "ckd_item";

describe.each(drivers)(
  "[Integration][$label] a changed column keeps the rest of its definition",
  ({ type, options }: TestDriverConfig) => {
    let dir: string;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    async function connected<R>(
      synchronize: boolean,
      entities: () => any[],
      use: (em: any, entities: any[]) => Promise<R>,
    ): Promise<R> {
      let classes: any[] = [];
      const conn = await createTestConnection(
        { ...options, synchronize, logging: false },
        () => ({ entities: (classes = entities()) }),
      );
      try {
        return await use(conn.em, classes);
      } finally {
        await conn.cleanup();
      }
    }

    const run = (...statements: string[]) =>
      connected(false, () => [], async (em) => {
        for (const statement of statements) await em.query(statement);
      });

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-ckd-"));
      await run(`DROP TABLE IF EXISTS ${q(TABLE)}`);
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await run(`DROP TABLE IF EXISTS ${q(TABLE)}`);
    }, 30000);

    /** Brings the table to the entities, and returns what undoes it. */
    const ways: Array<[string, (entities: () => any[]) => Promise<string[] | null>]> = [
      [
        "synchronize",
        async (entities) => {
          await connected(true, entities, async () => undefined);
          return null;
        },
      ],
      [
        "migrate:generate",
        async (entities) => {
          resetMetadata();
          const cli = new MigrationCli([], {
            ...options,
            entities: entities(),
            synchronize: false,
            logging: false,
          } as any);
          await cli.connect();
          cli.setGenerateOptions({ outputDir: path.join(dir, "migrations") });
          let sql: { up: string[]; down: string[] };
          try {
            sql = ((await cli.execute("migrate:generate")) as any).sql;
          } finally {
            await cli.close();
          }
          await run(...sql.up);
          return sql.down;
        },
      ],
    ];

    describe.each(ways)("%s", (_way, change) => {
      it("keeps an auto-increment key generating when its type grows", async () => {
        const version = (keyType: ColumnOption["type"]) => () => {
          @Entity({ name: TABLE })
          class Item {
            @PrimaryGeneratedColumn({ type: keyType } as any) id!: number;
            @Column({ type: "varchar", length: 20 }) name!: string;
          }
          return [Item];
        };
        await connected(true, version("int"), (em, [Item]) => em.save(Item, { name: "first" }));

        const down = await change(version("bigint"));
        await run(
          type === "mysql"
            ? `ALTER TABLE ${q(TABLE)} AUTO_INCREMENT = 2147483648`
            : `SELECT setval(pg_get_serial_sequence('"${TABLE}"', 'id'), 2147483647)`,
        );
        await connected(false, version("bigint"), async (em, [Item]) => {
          await em.save(Item, { name: "past int" });
          const rows = await em.find(Item, { orderBy: { id: "ASC" } });
          expect(rows.map((row: any) => Number(row.id))).toEqual([1, 2147483648]);
        });

        if (!down) return;
        await run(
          `DELETE FROM ${q(TABLE)} WHERE ${q("id")} > 1`,
          type === "mysql"
            ? `ALTER TABLE ${q(TABLE)} AUTO_INCREMENT = 2`
            : `SELECT setval(pg_get_serial_sequence('"${TABLE}"', 'id'), 1)`,
          ...down,
        );
        await connected(false, version("int"), async (em, [Item]) => {
          await em.save(Item, { name: "after down" });
          expect(await em.count(Item)).toBe(2);
        });
      }, 60000);

      if (type !== "mysql") return;

      it.each<[label: string, ddl: string, value: string, option: ColumnOption]>([
        ["a wider decimal", "decimal(20,6)", "123.456789", { type: "decimal" }],
        ["a longtext declared as text", "longtext", `'${"x".repeat(70000)}'`, { type: "text" }],
        ["an unsigned int", "int unsigned DEFAULT 7", "4000000000", { type: "int" }],
        ["fractional seconds", "datetime(6)", "'2026-01-01 00:00:00.123456'", { type: "datetime" }],
        [
          "collation, comment and default",
          "varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT 'it''s' COMMENT 'the \\\\ ''note'''",
          "'a'",
          { type: "varchar", length: 20 },
        ],
        [
          "ON UPDATE",
          "datetime(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
          "'2026-01-01 00:00:00.123'",
          { type: "datetime" },
        ],
        ["invisibility", "int DEFAULT 1 INVISIBLE", "2", { type: "int" }],
      ])("a nullability change keeps %s", async (_label, ddl, value, option) => {
        const read = () =>
          connected(false, () => [], async (em) => {
            const [column] = await em.query(
              `SELECT COLUMN_TYPE AS type, COLUMN_DEFAULT AS def, EXTRA AS extra, COLLATION_NAME AS collation_name, COLUMN_COMMENT AS note, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${TABLE}' AND COLUMN_NAME = 'v'`,
            );
            const [row] = await em.query(`SELECT MD5(CAST(v AS CHAR)) AS v FROM ${TABLE}`);
            // MariaDB spells "no default" of a nullable column as NULL.
            return { ...column, def: column.def === "NULL" ? null : column.def, value: row.v };
          });
        await run(
          `CREATE TABLE ${TABLE} (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v ${ddl.replace(/^(\S+( unsigned)?( CHARACTER SET \S+ COLLATE \S+)?)/, "$1 NULL")})`,
          `INSERT INTO ${TABLE} (v) VALUES (${value})`,
        );
        const before = await read();
        expect(before.nullable).toBe("YES");

        const down = await change(() => {
          @Entity({ name: TABLE })
          class Item {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ ...option, nullable: false }) v!: any;
          }
          return [Item];
        });
        expect(await read()).toEqual({ ...before, nullable: "NO" });

        if (!down) return;
        await run(...down);
        expect(await read()).toEqual(before);
      }, 60000);

      it.each([
        ["", "price", "price"],
        [", also when the column is renamed", "unit_price", "unitPrice"],
      ])("a CHECK on the column stays%s", async (_label, before, after) => {
        const [{ version }] = await connected<any[]>(false, () => [], (em) =>
          em.query("SELECT VERSION() AS version"),
        );
        // MySQL refuses to rename a column that a CHECK uses.
        if (before !== after && !/mariadb/i.test(version)) return;

        await run(
          `CREATE TABLE ${TABLE} (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, ${before} int NULL CHECK (${before} > 0), qty int NULL CHECK (qty > 0))`,
        );
        const down = await change(() => {
          class Item {
            id!: number;
            qty!: number;
          }
          PrimaryGeneratedColumn()(Item.prototype, "id");
          Column({ type: "int", nullable: false })(Item.prototype, after);
          Column({ type: "bigint", nullable: true })(Item.prototype, "qty");
          Entity({ name: TABLE })(Item);
          return [Item];
        });
        const insert = (column: string, price: number, qty: number) =>
          run(`INSERT INTO ${TABLE} (${column}, qty) VALUES (${price}, ${qty})`);
        await insert(after, 1, 1);
        await expect(insert(after, 0, 1)).rejects.toThrow();
        await expect(insert(after, 1, 0)).rejects.toThrow();
        if (!down) return;
        await run(...down);
        await insert(before, 1, 1);
        await expect(insert(before, 0, 1)).rejects.toThrow();
        await expect(insert(before, 1, 0)).rejects.toThrow();
      }, 60000);

      it("a datetime(6) that becomes a timestamp keeps the current time as its default", async () => {
        await run(
          `CREATE TABLE ${TABLE} (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6))`,
        );
        const down = await change(() => {
          @Entity({ name: TABLE })
          class Item {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "timestamp" }) v!: Date;
          }
          return [Item];
        });
        const read = () =>
          connected<any[]>(false, () => [], (em) =>
            em.query(
              `SELECT COLUMN_TYPE AS type, COLUMN_DEFAULT AS def, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${TABLE}' AND COLUMN_NAME = 'v'`,
            ),
          );
        expect(await read()).toEqual([
          {
            type: "timestamp",
            def: expect.stringMatching(/^current_timestamp(\(\))?$/i),
            extra: expect.stringMatching(/on update current_timestamp(\(\))?$/i),
          },
        ]);
        if (!down) return;
        await run(...down);
        expect(await read()).toEqual([
          {
            type: "datetime(6)",
            def: expect.stringMatching(/^current_timestamp\(6\)$/i),
            extra: expect.stringMatching(/on update current_timestamp\(6\)$/i),
          },
        ]);
      }, 60000);

      it("a longer varchar keeps its collation and comment", async () => {
        await run(
          `CREATE TABLE ${TABLE} (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'note')`,
        );
        await change(() => {
          @Entity({ name: TABLE })
          class Item {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) v!: string;
          }
          return [Item];
        });
        await connected(false, () => [], async (em) => {
          const [column] = await em.query(
            `SELECT COLUMN_TYPE AS type, COLLATION_NAME AS collation_name, COLUMN_COMMENT AS note FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${TABLE}' AND COLUMN_NAME = 'v'`,
          );
          expect(column).toEqual({
            type: "varchar(40)",
            collation_name: "utf8mb4_bin",
            note: "note",
          });
        });
      }, 60000);
    });
  },
);
