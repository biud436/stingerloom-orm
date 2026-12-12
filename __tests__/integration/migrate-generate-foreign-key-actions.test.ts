/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:generate` changes a foreign key whose `onDelete` / `onUpdate` an
 * entity changed, against real servers (MySQL/MariaDB + PostgreSQL).
 *
 * It used to compare an existing table's constraints by name only, so a
 * relation given `onDelete: "CASCADE"` later kept refusing to delete a
 * referenced row. Now the constraint is dropped and added again with the
 * declared actions, and down() adds it back as the database had it.
 *
 * Runs only under INTEGRATION_TEST=true; individual drivers can be disabled
 * with INTEGRATION_TEST_MYSQL=false / INTEGRATION_TEST_POSTGRES=false.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Entity, ManyToOne, PrimaryGeneratedColumn, RelationColumn } from "../../src";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["mgfa_pet", "mgfa_owner"];

/** A pet whose owner relation declares `actions`. */
function entities(actions: { onDelete?: "CASCADE"; onUpdate?: "CASCADE" } = {}) {
  return (): any[] => {
    @Entity({ name: "mgfa_owner" })
    class Owner {
      @PrimaryGeneratedColumn() id!: number;
    }

    @Entity({ name: "mgfa_pet" })
    class Pet {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => Owner, () => undefined, actions)
      @RelationColumn({ name: "owner_id" })
      owner!: Owner;
    }

    return [Owner, Pet];
  };
}

const plain = entities();
const cascading = entities({ onDelete: "CASCADE", onUpdate: "CASCADE" });

describe.each(drivers)(
  "[Integration][$label] migrate:generate changes foreign key actions",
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

    async function run(statements: string[]): Promise<any> {
      const conn = await connect();
      try {
        let last: any;
        for (const statement of statements) last = await conn.em.query(statement);
        return last;
      } finally {
        await conn.cleanup();
      }
    }

    async function dropAll(): Promise<void> {
      await run(TABLES.map((table) => `DROP TABLE IF EXISTS ${q(table)}`));
    }

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mgfa-"));
      await dropAll();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await dropAll();
      resetMetadata();
    }, 30000);

    async function synchronize(declared: () => any[]): Promise<void> {
      resetMetadata();
      const booted = await createTestConnection(
        { ...options, synchronize: { mode: true, continueOnError: false }, logging: false },
        () => ({ entities: declared() }),
      );
      await booted.cleanup();
    }

    async function generate(
      declared: () => any[],
    ): Promise<{ up: string[]; down: string[]; filePath: string }> {
      resetMetadata();
      const cli = new MigrationCli([], {
        ...options,
        entities: declared(),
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

    const NOTHING = { up: [], down: [], filePath: "" };

    /** Whether deleting an owner deletes its pet (CASCADE) or is refused. */
    async function deletingAnOwner(): Promise<"cascades" | "is refused"> {
      await run([
        `DELETE FROM ${q("mgfa_pet")}`,
        `DELETE FROM ${q("mgfa_owner")}`,
        `INSERT INTO ${q("mgfa_owner")} (${q("id")}) VALUES (1)`,
        `INSERT INTO ${q("mgfa_pet")} (${q("id")}, ${q("owner_id")}) VALUES (1, 1)`,
      ]);
      try {
        await run([`DELETE FROM ${q("mgfa_owner")} WHERE ${q("id")} = 1`]);
      } catch {
        return "is refused";
      }
      const rows = await run([`SELECT COUNT(*) AS n FROM ${q("mgfa_pet")}`]);
      expect(Number(rows[0].n)).toBe(0);
      return "cascades";
    }

    it("finds nothing to write for the actions each constraint was created with", async () => {
      await synchronize(plain);
      expect(await generate(plain)).toEqual(NOTHING);

      await dropAll();
      await synchronize(cascading);
      expect(await generate(cascading)).toEqual(NOTHING);
    }, 60000);

    it("adds the constraint again with CASCADE, and down() puts the old one back", async () => {
      await synchronize(plain);
      expect(await deletingAnOwner()).toBe("is refused");

      const migration = await generate(cascading);
      expect(migration.up).toHaveLength(2);
      await run(migration.up);

      expect(await deletingAnOwner()).toBe("cascades");
      expect(await generate(cascading)).toEqual(NOTHING);

      await run(migration.down);

      expect(await deletingAnOwner()).toBe("is refused");
      expect(await generate(plain)).toEqual(NOTHING);
    }, 90000);

    it("takes a constraint added by hand without actions as the plain relation's", async () => {
      await synchronize(plain);
      const conn = await connect();
      const name = String(
        (
          (await conn.em.query(
            type === "postgres"
              ? `SELECT conname AS name FROM pg_constraint WHERE contype = 'f' AND conrelid = 'mgfa_pet'::regclass`
              : `SELECT CONSTRAINT_NAME AS name FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'mgfa_pet'`,
          )) as any[]
        )[0].name,
      );
      await conn.cleanup();
      await run([
        type === "postgres"
          ? `ALTER TABLE ${q("mgfa_pet")} DROP CONSTRAINT ${q(name)}`
          : `ALTER TABLE ${q("mgfa_pet")} DROP FOREIGN KEY ${q(name)}`,
        `ALTER TABLE ${q("mgfa_pet")} ADD CONSTRAINT ${q(name)} FOREIGN KEY (${q("owner_id")}) REFERENCES ${q("mgfa_owner")} (${q("id")})`,
      ]);

      expect(await generate(plain)).toEqual(NOTHING);
    }, 60000);
  },
);
