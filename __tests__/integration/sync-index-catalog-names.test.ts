/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * synchronize against real servers (MySQL/MariaDB + PostgreSQL): an index
 * whose name PostgreSQL shortened is found on the next boot, a generated name
 * too long for MySQL is shortened, and `@JsonIndex` is created.
 *
 * PostgreSQL keeps an identifier longer than 63 bytes cut short. The index
 * passes compared the declared name as written, missed the stored one, and
 * created the index again on every boot. For `@Index()`, whose statement has
 * no IF NOT EXISTS, that failed with "already exists": a warning per boot, or
 * a failed boot under `continueOnError: false`.
 *
 * MySQL / MariaDB reject an identifier longer than 64 characters, so the same
 * entity's indexes failed there from the first boot. A generated name that
 * long is now cut to 55 characters plus `_` and an 8-character hash.
 *
 * `@JsonIndex` was written by migrate:generate but never by synchronize.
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
  PrimaryGeneratedColumn,
  UniqueIndex,
} from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { Logger } from "../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** Index names on this table run past 63 bytes. */
const LONG = "sicn_customer_subscription_billing_events";
const DOC = "sicn_doc";

describe.each(drivers)(
  "[Integration][$label] synchronize finds the indexes a table has",
  ({ type, options }: TestDriverConfig) => {
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);
    let lines: string[];

    async function query(statements: string[]): Promise<any[][]> {
      resetMetadata();
      const conn = await createTestConnection(
        { ...options, synchronize: false, logging: false },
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

    const dropAll = () =>
      query(
        [LONG, DOC].map((table) =>
          type === "postgres"
            ? `DROP TABLE IF EXISTS ${q(table)} CASCADE`
            : `DROP TABLE IF EXISTS ${q(table)}`,
        ),
      );

    beforeEach(async () => {
      lines = [];
      await dropAll();
    }, 30000);

    afterEach(async () => {
      Logger.reset();
      await dropAll();
      resetMetadata();
    }, 30000);

    /** Boots with synchronize and stops on the first failed DDL statement. */
    async function boot(entities: () => any[]): Promise<void> {
      resetMetadata();
      Logger.setOutput((message) => lines.push(message));
      try {
        const conn = await createTestConnection(
          {
            ...options,
            synchronize: { mode: true, continueOnError: false },
            logging: false,
          } as any,
          () => ({ entities: entities() }),
        );
        await conn.cleanup();
      } finally {
        Logger.reset();
      }
    }

    async function indexNames(table: string): Promise<string[]> {
      const [rows] = await query([
        type === "postgres"
          ? `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${table}' AND indexname <> '${table}_pkey'`
          : `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND INDEX_NAME <> 'PRIMARY'`,
      ]);
      return rows.map((row) => String(row.name)).sort();
    }

    const docs = (indexed: boolean) => () => {
      @Entity({ name: DOC })
      class Doc {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: type === "postgres" ? "jsonb" : "json", nullable: true })
        data!: unknown;
      }
      if (indexed) JsonIndex({ path: "tags" })(Doc.prototype, "data");
      return [Doc];
    };

    /** Every index this table declares gets a generated name past 64 characters. */
    const events = () => {
      @Entity({ name: LONG })
      @Index(["externalPaymentProviderReference", "amountInMinorUnits"])
      @UniqueIndex(["externalPaymentProviderReference", "amountInMinorUnits"])
      @FullTextIndex(["descriptionOfTheBillingEvent"])
      class Event {
        @PrimaryGeneratedColumn() id!: number;
        @Index() @Column({ type: "varchar", length: 40 })
        externalPaymentProviderReference!: string;
        @Column({ type: "int" }) amountInMinorUnits!: number;
        @Column({ type: "text" }) descriptionOfTheBillingEvent!: string;
      }
      return [Event];
    };

    async function generate(
      entities: () => any[],
    ): Promise<{ filePath: string; up: string[] }> {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-sicn-"));
      resetMetadata();
      const cli = new MigrationCli([], {
        ...options,
        entities: entities(),
        synchronize: false,
        logging: false,
      } as any);
      await cli.connect();
      cli.setGenerateOptions({ outputDir: dir });
      try {
        const result = (await cli.execute("migrate:generate")) as any;
        return { filePath: result.filePath, up: result.sql.up };
      } finally {
        await cli.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    if (type === "mysql") {
      it("creates indexes whose generated names run past 64 characters", async () => {
        await boot(events);
        const created = await indexNames(LONG);

        await boot(events);

        expect(await indexNames(LONG)).toEqual(created);
        expect(created).toHaveLength(4);
        for (const name of created) {
          expect(name.length).toBeLessThanOrEqual(64);
          expect(name).toMatch(/_[0-9a-f]{8}$/);
        }
        expect(lines.filter((line) => /WARN|Could not/.test(line))).toEqual([]);
        expect((await generate(events)).filePath).toBe("");
      }, 60000);

      it("builds the same indexes in a generated migration", async () => {
        await boot(events);
        const synced = await indexNames(LONG);
        await dropAll();
        await boot(() => {
          @Entity({ name: LONG })
          class Event {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 })
            externalPaymentProviderReference!: string;
            @Column({ type: "int" }) amountInMinorUnits!: number;
            @Column({ type: "text" }) descriptionOfTheBillingEvent!: string;
          }
          return [Event];
        });

        await query((await generate(events)).up);

        expect(await indexNames(LONG)).toEqual(synced);
      }, 60000);
    }

    if (type === "postgres") {
      const pgEvents = () => {
        @Entity({ name: LONG })
        @Index(["externalPaymentProviderReference", "amountInMinorUnits"])
        @UniqueIndex(["externalPaymentProviderReference", "amountInMinorUnits"])
        @FullTextIndex(["descriptionOfTheBillingEvent"])
        class Event {
          @PrimaryGeneratedColumn() id!: number;
          @Index() @Column({ type: "varchar", length: 40 })
          externalPaymentProviderReference!: string;
          @Column({ type: "int" }) amountInMinorUnits!: number;
          @Column({ type: "text" }) descriptionOfTheBillingEvent!: string;
          @JsonIndex({ path: "tags" }) @Column({ type: "jsonb", nullable: true })
          payloadOfTheProviderWebhookCallThatCreatedIt!: unknown;
        }
        return [Event];
      };

      it("boots again on a table whose index names PostgreSQL shortened", async () => {
        await boot(pgEvents);
        const created = await indexNames(LONG);

        await boot(pgEvents);
        await boot(pgEvents);

        expect(await indexNames(LONG)).toEqual(created);
        expect(created).toHaveLength(5);
        expect(created.every((name) => Buffer.byteLength(name) <= 63)).toBe(true);
        expect(lines.filter((line) => /WARN|Could not/.test(line))).toEqual([]);
      }, 60000);

      it("creates a @JsonIndex with the table", async () => {
        await boot(docs(true));

        expect(await indexNames(DOC)).toEqual(["idx_sicn_doc_data_tags_gin"]);
      }, 60000);

      it("adds a @JsonIndex to a table that exists, as a migration would", async () => {
        await boot(docs(false));

        await boot(docs(true));

        expect(await indexNames(DOC)).toEqual(["idx_sicn_doc_data_tags_gin"]);
        expect((await generate(docs(true))).filePath).toBe("");
      }, 60000);
    }

    if (type === "mysql") {
      it("creates no @JsonIndex and says so once per boot", async () => {
        await boot(docs(true));

        expect(await indexNames(DOC)).toEqual([]);
        const warnings = lines.filter((line) => line.includes("@JsonIndex"));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("@JsonIndex on Doc.data creates no index on MySQL / MariaDB");
      }, 60000);
    }
  },
);
