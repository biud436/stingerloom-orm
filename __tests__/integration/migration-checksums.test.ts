/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Migration checksums on a real PostgreSQL / MySQL (MariaDB): the checksum
 * column is added to a tracking table from before checksums, its rows are
 * filled in on the next run, and an applied migration edited since warns.
 */
import "reflect-metadata";
import { createTestConnection, type TestConnectionResult } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { qi } from "./helpers/driver-helpers";
import { DatabaseClient } from "../../src/DatabaseClient";
import { Logger } from "../../src/utils/Logger";
import {
  Migration,
  MigrationContext,
  MySqlMigrationRunner,
  PostgresMigrationRunner,
} from "../../src/migration";

describe.each(getTestDrivers())("[Integration] $label: migration checksums", ({ type, options }: TestDriverConfig) => {
  let conn: TestConnectionResult;
  const sfx = String(Date.now()).slice(-6);
  const trackingTable = `ck_mig_${sfx}`;
  const itemsTable = `ck_items_${sfx}`;
  const t = (name: string) => qi(type, name);
  let warnings: string[];

  class AddItems extends Migration {
    get name() {
      return `add_items_${sfx}`;
    }
    async up(ctx: MigrationContext) {
      await ctx.query(`CREATE TABLE ${t(itemsTable)} (${t("id")} INT PRIMARY KEY)`);
    }
    async down(ctx: MigrationContext) {
      await ctx.query(`DROP TABLE ${t(itemsTable)}`);
    }
  }

  class AddItemsEdited extends Migration {
    get name() {
      return `add_items_${sfx}`;
    }
    async up(ctx: MigrationContext) {
      await ctx.query(`CREATE TABLE ${t(itemsTable)} (${t("id")} INT PRIMARY KEY, ${t("label")} VARCHAR(20))`);
    }
    async down(ctx: MigrationContext) {
      await ctx.query(`DROP TABLE ${t(itemsTable)}`);
    }
  }

  beforeAll(async () => {
    conn = await createTestConnection({ synchronize: false, logging: false, ...options } as any, () => ({
      entities: [],
    }));
  }, 60000);

  beforeEach(() => {
    warnings = [];
    Logger.setOutput((line) => {
      if (line.includes(" WARN ")) warnings.push(line);
    });
  });

  afterEach(async () => {
    Logger.reset();
    await query(`DROP TABLE IF EXISTS ${t(itemsTable)}`);
    await query(`DROP TABLE IF EXISTS ${t(trackingTable)}`);
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  }, 30000);

  const query = (sql: string) => DatabaseClient.getInstance().getConnection().query(sql);
  const runner = (...migrations: Migration[]) => {
    const Runner = type === "postgres" ? PostgresMigrationRunner : MySqlMigrationRunner;
    return new Runner(migrations, conn.em.getDriver() as any, { query }, {
      tableName: trackingTable,
      lockId: `ck_lock_${sfx}`,
    });
  };
  const rows = async () =>
    (await query(`SELECT ${t("name")}, ${t("checksum")} FROM ${t(trackingTable)} ORDER BY ${t("id")}`)) as any[];
  const changedWarnings = () => warnings.filter((w) => w.includes("changed after it was applied"));

  it("records a checksum with each applied migration", async () => {
    await runner(new AddItems()).runAll();
    expect((await rows()).map((r) => r.checksum)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  });

  it("adds the column to a tracking table from before checksums, fills it, then warns on an edit", async () => {
    const pk = type === "postgres" ? "SERIAL PRIMARY KEY" : "INT AUTO_INCREMENT PRIMARY KEY";
    await query(
      `CREATE TABLE ${t(trackingTable)} (${t("id")} ${pk}, ${t("name")} VARCHAR(255) NOT NULL UNIQUE, ` +
        `${t("executed_at")} TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
    );
    await query(`INSERT INTO ${t(trackingTable)} (${t("name")}) VALUES ('add_items_${sfx}')`);
    await query(`CREATE TABLE ${t(itemsTable)} (${t("id")} INT PRIMARY KEY)`);

    expect(await runner(new AddItems()).runAll()).toEqual([]);
    expect((await rows()).map((r) => r.checksum)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(changedWarnings()).toEqual([]);

    await runner(new AddItemsEdited()).runAll();
    expect(changedWarnings()).toHaveLength(1);
  });
});
