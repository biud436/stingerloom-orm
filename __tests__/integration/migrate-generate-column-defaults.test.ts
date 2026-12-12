/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` writes the column defaults an entity changes, against
 * real servers (MySQL/MariaDB + PostgreSQL).
 *
 * It used not to compare defaults at all: a default changed on an existing
 * column stayed as it was in the database. Now a declared default that
 * differs from the database's is set in up() and the previous one restored
 * in down(). A default the entity does not declare stays; `default: null`
 * drops one.
 *
 * Each server spells a default its own way (`'a'::character varying`,
 * `current_timestamp()`, `1.50`), so the first case checks that the defaults
 * a table was created with are not reported again.
 *
 * Runs only under INTEGRATION_TEST=true; individual drivers can be disabled
 * with INTEGRATION_TEST_MYSQL=false / INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, PrimaryGeneratedColumn } from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

const TABLE = "mgcd_item";

/** Item as first deployed. */
function v1(): any[] {
  @Entity({ name: TABLE })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, default: "draft" }) status!: string;
    @Column({ type: "int", default: 0 }) qty!: number;
    @Column({ type: "decimal", precision: 10, scale: 2, default: 1.5 }) price!: string;
    @Column({ type: "boolean", default: true }) visible!: boolean;
    @Column({ type: "varchar", length: 20, default: "it's \\ x" }) note!: string;
    @Column({ type: "varchar", length: 20, nullable: true, default: "x" }) label!: string | null;
    @Column({ type: "varchar", length: 20, nullable: true }) legacy!: string | null;
    @Column({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) createdAt!: Date;
    @Column({ type: "datetime", default: "(now())" }) touchedAt!: Date;
    @Column({ type: "date", nullable: true, default: "2020-01-01" }) since!: string | null;
  }
  return [Item];
}

/** Item later: four defaults changed and `label`'s dropped. */
function v2(): any[] {
  @Entity({ name: TABLE })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, default: "active" }) status!: string;
    @Column({ type: "int", default: 5 }) qty!: number;
    @Column({ type: "decimal", precision: 10, scale: 2, default: 2.25 }) price!: string;
    @Column({ type: "boolean", default: false }) visible!: boolean;
    @Column({ type: "varchar", length: 20, default: "it's \\ x" }) note!: string;
    @Column({ type: "varchar", length: 20, nullable: true, default: null }) label!: string | null;
    @Column({ type: "varchar", length: 20, nullable: true }) legacy!: string | null;
    @Column({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) createdAt!: Date;
    @Column({ type: "datetime", default: "(now())" }) touchedAt!: Date;
    @Column({ type: "date", nullable: true, default: "2020-01-01" }) since!: string | null;
  }
  return [Item];
}

/** Item with `legacy` wider and still no default declared. */
function v3(): any[] {
  @Entity({ name: TABLE })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, default: "draft" }) status!: string;
    @Column({ type: "int", default: 0 }) qty!: number;
    @Column({ type: "decimal", precision: 10, scale: 2, default: 1.5 }) price!: string;
    @Column({ type: "boolean", default: true }) visible!: boolean;
    @Column({ type: "varchar", length: 20, default: "it's \\ x" }) note!: string;
    @Column({ type: "varchar", length: 20, nullable: true, default: "x" }) label!: string | null;
    @Column({ type: "varchar", length: 40, nullable: true }) legacy!: string | null;
    @Column({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) createdAt!: Date;
    @Column({ type: "datetime", default: "(now())" }) touchedAt!: Date;
    @Column({ type: "date", nullable: true, default: "2020-01-01" }) since!: string | null;
  }
  return [Item];
}

describe.each(drivers)(
  "[Integration][$label] migrate:generate writes changed column defaults",
  ({ type, options }: TestDriverConfig) => {
    let dir: string;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    async function connect() {
      resetMetadata();
      return createTestConnection(
        { ...options, synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
    }

    async function run(statements: string[]): Promise<any[]> {
      const conn = await connect();
      try {
        let last: any;
        for (const statement of statements) last = await conn.em.query(statement);
        return last as any[];
      } finally {
        await conn.cleanup();
      }
    }

    const dropTable = () => run([`DROP TABLE IF EXISTS ${q(TABLE)}`]);

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgcd-"));
      await dropTable();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await dropTable();
      resetMetadata();
    }, 30000);

    async function synchronize(entities: () => any[]): Promise<void> {
      resetMetadata();
      const booted = await createTestConnection(
        { ...options, synchronize: { mode: true, continueOnError: false }, logging: false },
        () => ({ entities: entities() }),
      );
      await booted.cleanup();
    }

    async function generate(
      entities: () => any[],
    ): Promise<{ up: string[]; down: string[]; filePath: string }> {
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
        return { ...result.sql, filePath: result.filePath };
      } finally {
        await cli.close();
      }
    }

    /** v1's table, with a default on `legacy` that no entity declares. */
    async function deploy(): Promise<void> {
      await synchronize(v1);
      await run([
        `ALTER TABLE ${q(TABLE)} ALTER COLUMN ${q("legacy")} SET DEFAULT 'by hand'`,
      ]);
    }

    /** The defaults a row inserted with no values gets. */
    async function defaults(): Promise<Record<string, unknown>> {
      const [row] = await run([
        `DELETE FROM ${q(TABLE)}`,
        type === "postgres"
          ? `INSERT INTO ${q(TABLE)} DEFAULT VALUES`
          : `INSERT INTO ${q(TABLE)} () VALUES ()`,
        `SELECT * FROM ${q(TABLE)}`,
      ]);
      return {
        status: row.status,
        qty: Number(row.qty),
        price: Number(row.price),
        visible: Boolean(Number(row.visible)),
        note: row.note,
        label: row.label,
        legacy: row.legacy,
      };
    }

    const V1_DEFAULTS = {
      status: "draft",
      qty: 0,
      price: 1.5,
      visible: true,
      note: "it's \\ x",
      label: "x",
      legacy: "by hand",
    };

    it("finds nothing to write for the defaults the table was created with", async () => {
      await deploy();

      const migration = await generate(v1);

      expect(migration).toEqual({ up: [], down: [], filePath: "" });
      expect(await defaults()).toEqual(V1_DEFAULTS);
    }, 60000);

    it("sets v2's defaults, drops label's, keeps legacy's, and restores v1's in down()", async () => {
      await deploy();

      const migration = await generate(v2);
      expect(migration.up).toHaveLength(5);
      await run(migration.up);

      expect(await defaults()).toEqual({
        status: "active",
        qty: 5,
        price: 2.25,
        visible: false,
        note: "it's \\ x",
        label: null,
        legacy: "by hand",
      });
      expect(await generate(v2)).toEqual({ up: [], down: [], filePath: "" });

      await run(migration.down);

      expect(await defaults()).toEqual(V1_DEFAULTS);
      expect(await generate(v1)).toEqual({ up: [], down: [], filePath: "" });
    }, 90000);

    it("keeps a default the entity does not declare on a column whose type changes", async () => {
      await deploy();

      const migration = await generate(v3);
      expect(migration.up).toHaveLength(1);
      await run(migration.up);

      expect(await defaults()).toEqual(V1_DEFAULTS);

      await run(migration.down);

      expect(await defaults()).toEqual(V1_DEFAULTS);
    }, 60000);

    if (type === "postgres") {
      it("matches a jsonb default PostgreSQL rewrote, and an expression it keeps as a cast literal", async () => {
        const entities = () => {
          @Entity({ name: TABLE })
          class Item {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "jsonb", default: '{"b":1,"a":[1,2]}' }) meta!: object;
            @Column({ type: "jsonb", default: "('{}'::jsonb)" }) extra!: object;
            @Column({ type: "timestamptz", default: "(now())" }) at!: Date;
          }
          return [Item];
        };
        await synchronize(entities);

        expect(await generate(entities)).toEqual({ up: [], down: [], filePath: "" });
      }, 60000);
    }
  },
);
