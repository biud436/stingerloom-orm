/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A JSON column on a table that already exists, against real servers.
 *
 * MariaDB has no JSON type: a column declared JSON is a `longtext` with a
 * `json_valid()` CHECK, which is what the catalog reports. The schema diff
 * used to take it for a `longtext`, so every boot altered it again and
 * `migrate:generate` never ran out of changes.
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
import { Logger } from "../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];
const TABLE = "mgjc_event";

/** The table with a `payload` column of the given type. */
const version = (option: ColumnOption) => (): any[] => {
  @Entity({ name: TABLE })
  class Event {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ nullable: true, ...option }) payload!: any;
  }
  return [Event];
};

describe.each(drivers)(
  "[Integration][$label] a JSON column of an existing table",
  ({ type, options }: TestDriverConfig) => {
    let dir: string;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    /** Runs `use` on a connection that has the entities of a version. */
    async function boot<R>(
      synchronize: boolean,
      entities: () => any[],
      use: (em: any, entities: any[]) => Promise<R>,
    ): Promise<R> {
      let classes: any[] = [];
      const conn = await createTestConnection(
        {
          ...options,
          logging: false,
          synchronize: synchronize && { mode: true, logDDL: true },
        },
        () => ({ entities: (classes = entities()) }),
      );
      try {
        return await use(conn.em, classes);
      } finally {
        await conn.cleanup();
      }
    }

    const drop = () =>
      boot(false, () => [], (em) => em.query(`DROP TABLE IF EXISTS ${q(TABLE)}`));

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgjc-"));
      await drop();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await drop();
    }, 30000);

    /** What migrate:generate writes for the entities, or empty lists. */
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
        const result = (await cli.execute("migrate:generate")) as any;
        return result?.sql ?? { up: [], down: [] };
      } finally {
        await cli.close();
      }
    }

    it.each([
      ["json", { type: "json" }],
      ["longtext", { type: "longtext" }],
    ] as Array<[string, ColumnOption]>)("declared %s is left as it is", async (_label, option) => {
      await boot(true, version(option), async () => undefined);

      const lines: string[] = [];
      Logger.setOutput((line) => void lines.push(line));
      try {
        await boot(true, version(option), async () => undefined);
      } finally {
        Logger.reset();
      }
      expect(lines.filter((line) => /ALTER TABLE/i.test(line))).toEqual([]);
      expect(await generate(version(option))).toEqual({ up: [], down: [] });
    }, 60000);

    if (type !== "mysql") return;

    it("changed to text takes any text, and changes back in down()", async () => {
      await boot(true, version({ type: "json" }), async (em, [Event]) => {
        await em.save(Event, { payload: { kept: 1 } });
      });

      const { up, down } = await generate(version({ type: "text" }));
      expect(up).toHaveLength(1);
      await boot(false, version({ type: "text" }), async (em, [Event]) => {
        for (const statement of up) await em.query(statement);
        await em.save(Event, { payload: "not json" });
        const rows = await em.find(Event, { orderBy: { id: "ASC" } });
        expect(rows).toHaveLength(2);
        expect(JSON.parse(rows[0].payload)).toEqual({ kept: 1 });
        expect(rows[1].payload).toBe("not json");
        await em.delete(Event, { id: rows[1].id });
        for (const statement of down) await em.query(statement);
      });
      expect(await generate(version({ type: "json" }))).toEqual({ up: [], down: [] });
    }, 60000);
  },
);
