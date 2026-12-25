/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * New values of a PostgreSQL enum reach the type the column uses, with
 * `synchronize: true` and with a migration that `migrate:generate` writes.
 *
 * An enum type is named after its column (`<table>_<column>_enum`) or by
 * `enumName`, and PostgreSQL keeps a column's type when the column is renamed.
 * Both paths looked for the type under its declared name, so after a rename,
 * or a changed `enumName`, they created a second type that no column used and
 * added the values there. A generated migration also added every value at the
 * end, which changes what ORDER BY returns.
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
import { Logger } from "../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers } from "./helpers/driver-config";

const postgres = (process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : []).find(
  ({ type }) => type === "postgres",
);
const integrationDescribe = postgres ? describe : describe.skip;
const TABLE = "peu_item";

integrationDescribe(
  "[Integration][PostgreSQL] the enum type a column uses",
  () => {
    const options = postgres?.options;
    let dir: string;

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

    /** The enum types of this suite, as `name: values`. */
    const types = () =>
      connected(false, () => [], async (em) => {
        const rows = await em.query(
          `SELECT t.typname AS name, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS labels FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname LIKE 'peu\\_%' GROUP BY t.typname ORDER BY t.typname`,
        );
        return rows.map((row: any) => `${row.name}: ${row.labels}`);
      });

    const drop = async () => {
      await run(`DROP TABLE IF EXISTS "${TABLE}", "${TABLE}_new"`);
      for (const type of await types()) await run(`DROP TYPE "${type.split(":")[0]}"`);
    };

    const entity = (column: string, options: ColumnOption) => () => {
      class Item {
        id!: number;
      }
      PrimaryGeneratedColumn()(Item.prototype, "id");
      Column({ type: "enum", ...options })(Item.prototype, column);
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

    const ways: Array<[string, (entities: () => any[]) => Promise<void>]> = [
      ["synchronize", (entities) => connected(true, entities, async () => undefined)],
      ["migrate:generate", async (entities) => run(...(await generate(entities)).up)],
    ];

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-peu-"));
      await drop();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await drop();
    }, 30000);

    describe.each(ways)("%s", (_way, change) => {
      const saves = (entities: () => any[], column: string, value: string) =>
        connected(false, entities, async (em, [Item]) => {
          await em.save(Item, { [column]: value });
          const rows = await em.find(Item, { orderBy: { [column]: "ASC" } });
          return rows.map((row: any) => row[column]);
        });

      it("adds a value to a column renamed at the same time", async () => {
        const before = entity("user_state", { enumValues: ["on", "off"] });
        await connected(true, before, (em, [Item]) => em.save(Item, { user_state: "off" }));

        const after = entity("userState", { enumValues: ["on", "off", "new"] });
        await change(after);
        expect(await types()).toEqual([`${TABLE}_user_state_enum: on,off,new`]);
        expect(await saves(after, "userState", "new")).toEqual(["off", "new"]);
        expect((await generate(after)).up).toEqual([]);
      }, 60000);

      it("adds a value to a column renamed earlier", async () => {
        await connected(
          true,
          entity("user_state", { enumValues: ["on", "off"] }),
          (em, [Item]) => em.save(Item, { user_state: "off" }),
        );
        await run(`ALTER TABLE "${TABLE}" RENAME COLUMN "user_state" TO "mood"`);

        const after = entity("mood", { enumValues: ["on", "off", "new"] });
        await change(after);
        expect(await types()).toEqual([`${TABLE}_user_state_enum: on,off,new`]);
        expect(await saves(after, "mood", "new")).toEqual(["off", "new"]);
      }, 60000);

      it("adds a value to the type a column has when its enumName changed", async () => {
        await connected(
          true,
          entity("state", { enumName: "peu_state", enumValues: ["on", "off"] }),
          (em, [Item]) => em.save(Item, { state: "off" }),
        );
        const after = entity("state", {
          enumName: "peu_status",
          enumValues: ["on", "off", "new"],
        });
        await change(after);
        expect(await types()).toEqual(["peu_state: on,off,new"]);
        expect(await saves(after, "state", "new")).toEqual(["off", "new"]);
      }, 60000);

      it("keeps the declared order of the values", async () => {
        await connected(true, entity("size", { enumValues: ["small", "large"] }), (em, [Item]) =>
          em.save(Item, { size: "large" }),
        );
        const after = entity("size", { enumValues: ["tiny", "small", "medium", "large", "huge"] });
        await change(after);
        expect(await types()).toEqual([`${TABLE}_size_enum: tiny,small,medium,large,huge`]);
        expect(await saves(after, "size", "medium")).toEqual(["medium", "large"]);
      }, 60000);

      it("adds the values of every column that shares the type", async () => {
        await run(
          `CREATE TYPE "peu_role" AS ENUM ('x', 'y')`,
          `CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, a "peu_role", b "peu_role")`,
        );
        const after = () => {
          class Item {
            id!: number;
          }
          PrimaryGeneratedColumn()(Item.prototype, "id");
          // Its own name, and none of the values b adds.
          Column({ type: "enum", enumValues: ["x", "y"], nullable: true })(Item.prototype, "a");
          Column({ type: "enum", enumName: "peu_role", enumValues: ["w", "x", "z"], nullable: true })(
            Item.prototype,
            "b",
          );
          Entity({ name: TABLE })(Item);
          return [Item];
        };
        await change(after);
        expect(await types()).toEqual(["peu_role: w,x,y,z"]);
        expect(await saves(after, "b", "z")).toEqual(["z"]);
        expect((await generate(after)).up).toEqual([]);
      }, 60000);

      it("uses a type that exists already for a new table", async () => {
        await run(
          `CREATE TYPE "peu_old" AS ENUM ('on')`,
          `CREATE TYPE "peu_state" AS ENUM ('on')`,
          `CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, state "peu_old")`,
        );
        const state: ColumnOption = {
          type: "enum",
          enumName: "peu_state",
          enumValues: ["on", "off"],
          nullable: true,
        };
        await change(() => {
          class Item {
            id!: number;
          }
          class Other {
            id!: number;
          }
          for (const [target, name] of [[Item, TABLE], [Other, `${TABLE}_new`]] as const) {
            PrimaryGeneratedColumn()(target.prototype, "id");
            Column(state)(target.prototype, "state");
            Entity({ name })(target);
          }
          return [Item, Other];
        });
        expect(await types()).toEqual(["peu_old: on,off", "peu_state: on,off"]);
        await run(`INSERT INTO "${TABLE}_new" (state) VALUES ('off')`);
      }, 60000);

      it("creates the type of a column that is added", async () => {
        await run(`CREATE TABLE "${TABLE}" (id serial PRIMARY KEY)`);
        const after = entity("state", { enumValues: ["on", "off"], nullable: true });
        await change(after);
        expect(await types()).toEqual([`${TABLE}_state_enum: on,off`]);
        expect(await saves(after, "state", "off")).toEqual(["off"]);
      }, 60000);
    });

    describe("a type that a new and an existing table share", () => {
      const column = (values: string[]): ColumnOption => ({
        type: "enum",
        enumName: "peu_state",
        enumValues: values,
        nullable: true,
      });
      const tables = (existing: string[], added: string[], newFirst: boolean) => () => {
        class Item {
          id!: number;
        }
        class Other {
          id!: number;
        }
        const definitions = [
          [Item, TABLE, existing],
          [Other, `${TABLE}_new`, added],
        ] as const;
        for (const [target, name, values] of newFirst ? [...definitions].reverse() : definitions) {
          PrimaryGeneratedColumn()(target.prototype, "id");
          Column(column([...values]))(target.prototype, "state");
          Entity({ name })(target);
        }
        return newFirst ? [Other, Item] : [Item, Other];
      };
      const boot = async (synchronize: boolean | "dry-run", entities: () => any[]) => {
        const lines: string[] = [];
        Logger.reset();
        Logger.setOutput((line) => lines.push(line));
        try {
          await connected(synchronize as boolean, entities, async () => undefined);
        } finally {
          Logger.reset();
        }
        return lines.filter((line) => /peu_state/.test(line) && /TYPE|Enum type/.test(line));
      };

      beforeEach(() =>
        run(
          `CREATE TYPE "peu_state" AS ENUM ('a', 'b')`,
          `CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, state "peu_state")`,
        ),
      );

      it.each([
        ["the existing table declares more", ["a", "b", "c"], ["a", "b"], false],
        ["the existing table declares more, new table first", ["a", "b", "c"], ["a", "b"], true],
        ["the new table declares more", ["a", "b"], ["a", "b", "c"], false],
        ["the new table declares more, new table first", ["a", "b"], ["a", "b", "c"], true],
      ])("%s", async (_title, existing, added, newFirst) => {
        const dryRun = await boot("dry-run", tables(existing, added, newFirst));
        expect(dryRun).toHaveLength(1);
        expect(dryRun[0]).toContain("ALTER TYPE peu_state ADD VALUE IF NOT EXISTS 'c'");

        // No warning about a value that the other table declares.
        expect(await boot(true, tables(existing, added, newFirst))).toEqual([]);
        expect(await types()).toEqual(["peu_state: a,b,c"]);
        expect(await boot(true, tables(existing, added, newFirst))).toEqual([]);
      }, 60000);

      it.each([false, true])(
        "logs a new type once in dry-run mode (new table first: %s)",
        async (newFirst) => {
          await run(`DROP TABLE "${TABLE}"`, `DROP TYPE "peu_state"`);
          await run(`CREATE TABLE "${TABLE}" (id serial PRIMARY KEY)`);
          const lines = await boot("dry-run", tables(["a", "b"], ["a", "b", "c"], newFirst));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain("CREATE TYPE peu_state AS ENUM ('a', 'b', 'c')");
        },
        60000,
      );

      it("logs a value placed before another one once in dry-run mode", async () => {
        await run(
          `DROP TABLE "${TABLE}"`,
          `DROP TYPE "peu_state"`,
          `CREATE TYPE "peu_state" AS ENUM ('a', 'c')`,
          `CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, state "peu_state")`,
        );
        const lines = await boot("dry-run", tables(["a", "b"], ["a", "b", "c"], false));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("ADD VALUE IF NOT EXISTS 'b' BEFORE 'c'");
      }, 60000);

      it.each([false, true])(
        "creates a type with every value when one column names another's default type (%s)",
        async (namedFirst) => {
          await run(`DROP TABLE "${TABLE}"`, `DROP TYPE "peu_state"`);
          await boot(true, () => {
            class Item {
              id!: number;
            }
            class Other {
              id!: number;
            }
            const define = [
              () => {
                Column({ type: "enum", enumValues: ["a", "b", "c"], nullable: true })(Item.prototype, "state");
                PrimaryGeneratedColumn()(Item.prototype, "id");
                Entity({ name: TABLE })(Item);
              },
              () => {
                Column({ ...column(["a", "b"]), enumName: `${TABLE}_state_enum` })(Other.prototype, "state");
                PrimaryGeneratedColumn()(Other.prototype, "id");
                Entity({ name: `${TABLE}_new` })(Other);
              },
            ];
            for (const step of namedFirst ? define.reverse() : define) step();
            return [Item, Other];
          });
          expect(await types()).toEqual([`${TABLE}_state_enum: a,b,c`]);
        },
        60000,
      );

      it("warns once about a value that neither declares", async () => {
        const lines = await boot(true, tables(["a"], ["a"], false));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('Enum type peu_state still has "b"');
      }, 60000);
    });
  },
);
