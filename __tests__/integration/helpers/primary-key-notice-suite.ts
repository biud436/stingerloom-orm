/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What `synchronize` and `migrate:generate` say about a table whose primary
 * key is not the declared one. Neither changes the key, and both used to
 * report no difference: the next save failed instead.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["pkn_order", "pkn_line", "pkn_token", "pkn_dog", "pkn_animal"];

/** An order whose key is `id`, or `id` and `region`, or generated. */
function order(key: "id" | "both" | "generated") {
  return (): any[] => {
    if (key === "generated") {
      @Entity({ name: "pkn_order" })
      class Order {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "int" }) region!: number;
      }
      return [Order];
    }
    if (key === "both") {
      @Entity({ name: "pkn_order" })
      class Order {
        @PrimaryColumn({ type: "int" }) id!: number;
        @PrimaryColumn({ type: "int" }) region!: number;
      }
      return [Order];
    }
    @Entity({ name: "pkn_order" })
    class Order {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Column({ type: "int" }) region!: number;
    }
    return [Order];
  };
}

export function definePrimaryKeyNoticeSuite(
  label: string,
  /** Read when a connection opens, so a suite can prepare its database first. */
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: a primary key that is not the declared one`, () => {
    const q = (name: string) => (options().type === "mysql" ? `\`${name}\`` : `"${name}"`);
    let dir: string;

    async function run(statements: string[]): Promise<void> {
      resetMetadata();
      const conn = await createTestConnection(
        { ...options(), synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
      try {
        for (const statement of statements) await conn.em.query(statement);
      } finally {
        await conn.cleanup();
      }
    }

    const dropAll = () =>
      run([
        `DROP VIEW IF EXISTS ${q("pkn_view")}`,
        ...TABLES.map((table) => `DROP TABLE IF EXISTS ${q(table)}`),
      ]);

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-pkn-"));
      await dropAll();
    }, 30000);

    afterEach(async () => {
      Logger.reset();
      fs.rmSync(dir, { recursive: true, force: true });
      await dropAll();
      resetMetadata();
    }, 30000);

    /** The warnings about a primary key that `work` logs. */
    async function warnings(work: () => Promise<unknown>): Promise<string[]> {
      const lines: string[] = [];
      Logger.setOutput((message) => lines.push(message));
      try {
        await work();
      } finally {
        Logger.reset();
      }
      return lines
        .filter((line) => line.includes("changes a primary key"))
        .map((line) => line.replace(/^.*?WARN \[\w+\] /, ""));
    }

    async function boot(declared: () => any[], synchronize: any = true): Promise<void> {
      resetMetadata();
      const booted = await createTestConnection(
        { ...options(), synchronize, logging: false },
        () => ({ entities: declared() }),
      );
      await booted.cleanup();
    }

    async function generate(declared: () => any[]): Promise<void> {
      resetMetadata();
      const cli = new MigrationCli([], {
        ...options(),
        entities: declared(),
        synchronize: false,
        logging: false,
      } as any);
      await cli.connect();
      cli.setGenerateOptions({ outputDir: path.join(dir, "migrations") });
      try {
        await cli.execute("migrate:generate");
      } finally {
        await cli.close();
      }
    }

    const HINT =
      "Neither synchronize nor migrate:generate changes a primary key. " +
      "Write a migration for it (see docs/migrations.md#what-the-schema-diff-does-not-compare).";

    it("is named with both column lists", async () => {
      await boot(order("id"));
      const added = `The primary key of "pkn_order" is on (id) in the database, and Order declares it on (id, region). ${HINT}`;

      expect(await warnings(() => boot(order("both"), true))).toEqual([`[sync] ${added}`]);
      expect(await warnings(() => boot(order("both"), "safe"))).toEqual([`[sync] ${added}`]);
      expect(await warnings(() => generate(order("both")))).toEqual([added]);
    }, 60000);

    it("is named by migrate:generate alone when the database's key has more columns", async () => {
      await boot(order("both"));

      // Rows still save, and a partitioned table has to have such a key, so
      // not every boot says it.
      expect(await warnings(() => boot(order("id")))).toEqual([]);
      expect(await warnings(() => generate(order("id")))).toEqual([
        `The primary key of "pkn_order" is on (id, region) in the database, and Order declares it on (id). ${HINT}`,
      ]);
    }, 60000);

    it("is named when the database does not generate a key declared generated", async () => {
      await boot(order("id"));

      // On SQLite an INTEGER PRIMARY KEY is generated whatever declared it.
      expect(await warnings(() => boot(order("generated")))).toEqual(
        options().type === "sqlite"
          ? []
          : [
              `[sync] Order declares "id" of "pkn_order" generated, but the database does not generate it: every new row needs a value for it. ${HINT}`,
            ],
      );
    }, 60000);

    /** `pkn_order` without a generated key, with `extra` statements after. */
    async function orderTable(id: string, ...extra: string[]): Promise<void> {
      await run([
        `CREATE TABLE ${q("pkn_order")} (${q("id")} ${id}, ${q("region")} INTEGER NOT NULL)`,
        ...extra,
      ]);
    }

    it("is not reported for a generated key that a trigger fills", async () => {
      if (options().type === "sqlite") return;
      await orderTable(
        "INTEGER PRIMARY KEY",
        ...(options().type === "mysql"
          ? ["CREATE TRIGGER pkn_fill BEFORE INSERT ON `pkn_order` FOR EACH ROW SET NEW.id = 7"]
          : [
              `CREATE OR REPLACE FUNCTION pkn_fill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.id := 7; RETURN NEW; END $$`,
              `CREATE TRIGGER pkn_fill BEFORE INSERT ON "pkn_order" FOR EACH ROW EXECUTE PROCEDURE pkn_fill()`,
            ]),
      );

      expect(await warnings(() => boot(order("generated")))).toEqual([]);
      if (options().type === "postgres") await run(["DROP FUNCTION pkn_fill() CASCADE"]);
    }, 60000);

    it("is named on a boot when it refuses rows that a unique index on the declared key allows", async () => {
      await boot(order("id"));
      await run([
        `CREATE UNIQUE INDEX pkn_order_both ON ${q("pkn_order")} (${q("id")}, ${q("region")})`,
      ]);

      expect(await warnings(() => boot(order("both"), "safe"))).toEqual([
        `[sync] The primary key of "pkn_order" is on (id) in the database, and Order declares it on (id, region). ${HINT}`,
      ]);
    }, 60000);

    it("is named on a boot when it shares only some columns with the declared key", async () => {
      await run([
        `CREATE TABLE ${q("pkn_order")} (${q("id")} INTEGER NOT NULL, ${q("tenant")} INTEGER NOT NULL, ${q("region")} INTEGER NOT NULL, PRIMARY KEY (${q("id")}, ${q("tenant")}))`,
        `CREATE UNIQUE INDEX pkn_order_both ON ${q("pkn_order")} (${q("id")}, ${q("region")})`,
      ]);

      expect(await warnings(() => boot(order("both"), "safe"))).toEqual([
        `[sync] The primary key of "pkn_order" is on (id, tenant) in the database, and Order declares it on (id, region). ${HINT}`,
      ]);
    }, 60000);

    it("is not reported on a boot when the declared key has a unique index of its own", async () => {
      await boot(order("id"));
      await run([
        `ALTER TABLE ${q("pkn_order")} ADD COLUMN ${q("code")} VARCHAR(20)`,
        `CREATE UNIQUE INDEX pkn_order_code ON ${q("pkn_order")} (${q("code")})`,
      ]);
      const byCode = () => {
        @Entity({ name: "pkn_order" })
        class Order {
          @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
          @Column({ type: "int" }) id!: number;
          @Column({ type: "int" }) region!: number;
        }
        return [Order];
      };

      expect(await warnings(() => boot(byCode, "safe"))).toEqual([]);
      if (options().type !== "sqlite") {
        expect(await warnings(() => generate(byCode))).toEqual([
          `The primary key of "pkn_order" is on (id) in the database, and Order declares it on (code). ${HINT}`,
        ]);
      }
    }, 60000);

    it("is not reported for a table without a primary key", async () => {
      await orderTable("INTEGER NOT NULL UNIQUE");

      expect(await warnings(() => generate(order("both")))).toEqual([]);
    }, 60000);

    it("is not reported for a JOINED child whose key the database does not generate", async () => {
      const declared = () => {
        @Entity({ name: "pkn_animal" })
        @Inheritance({ strategy: "JOINED" })
        @DiscriminatorColumn({ name: "kind" })
        class Animal {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int" }) age!: number;
        }
        @Entity({ name: "pkn_dog" })
        @DiscriminatorValue("dog")
        class Dog extends Animal {
          @Column({ type: "int" }) barks!: number;
        }
        return [Animal, Dog];
      };
      await boot(declared);
      await run([
        `DROP TABLE ${q("pkn_dog")}`,
        `CREATE TABLE ${q("pkn_dog")} (${q("id")} INT PRIMARY KEY REFERENCES ${q("pkn_animal")} (${q("id")}), ${q("barks")} INTEGER NOT NULL)`,
      ]);

      expect(await warnings(() => boot(declared))).toEqual([]);
    }, 60000);

    it("is not reported when the same change gives the table the declared key", async () => {
      // MySQL changes the type and adds AUTO_INCREMENT in one statement, and a
      // recreated SQLite table has the declared key.
      if (options().type === "postgres") return;
      await orderTable("INTEGER PRIMARY KEY");
      const declared = () => {
        @Entity({ name: "pkn_order" })
        class Order {
          @PrimaryGeneratedColumn({ type: "bigint" } as any) id!: number;
          @Column({ type: "int" }) region!: number;
        }
        return [Order];
      };
      const recreated = () => {
        @Entity({ name: "pkn_order" })
        class Order {
          @PrimaryColumn({ type: "int" }) id!: number;
          @PrimaryColumn({ type: "varchar", length: 9 }) region!: string;
        }
        return [Order];
      };

      expect(
        await warnings(() => generate(options().type === "sqlite" ? recreated : declared)),
      ).toEqual([]);
    }, 60000);

    it("is not reported for a renamed key column", async () => {
      await boot(order("id"));
      const renamed = () => {
        @Entity({ name: "pkn_order" })
        class Order {
          @PrimaryColumn({ type: "int", name: "order_no", renamedFrom: "id" } as any) id!: number;
          @Column({ type: "int" }) region!: number;
        }
        return [Order];
      };

      expect(await warnings(() => generate(renamed))).toEqual([]);
    }, 60000);

    it("is not reported for a table the ORM created, or for a view", async () => {
      const declared = () => {
        @Entity({ name: "pkn_animal" })
        @Inheritance({ strategy: "JOINED" })
        @DiscriminatorColumn({ name: "kind" })
        class Animal {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int" }) age!: number;
        }
        @Entity({ name: "pkn_dog" })
        @DiscriminatorValue("dog")
        class Dog extends Animal {
          @Column({ type: "int" }) barks!: number;
        }
        @Entity({ name: "pkn_token" })
        class Token {
          @PrimaryGeneratedColumn("uuid") id!: string;
        }
        @Entity({ name: "pkn_line" })
        class Line {
          @PrimaryColumn({ name: "token_id", type: "uuid" }) tokenId!: string;
          @PrimaryColumn({ type: "int" }) no!: number;
          @ManyToOne(() => Token, () => undefined)
          @RelationColumn({ name: "token_id" })
          token!: Token;
        }
        return [Animal, Dog, Token, Line];
      };
      await boot(declared);
      await run([`CREATE VIEW ${q("pkn_view")} AS SELECT ${q("id")} FROM ${q("pkn_animal")}`]);
      const withView = () => {
        const entities = declared();
        @Entity({ name: "pkn_view" })
        class AnimalId {
          @PrimaryGeneratedColumn() id!: number;
        }
        return [...entities, AnimalId];
      };

      expect(await warnings(() => boot(withView))).toEqual([]);
      expect(await warnings(() => generate(withView))).toEqual([]);
    }, 60000);
  });
}
