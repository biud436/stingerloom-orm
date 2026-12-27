/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Several entities mapped to one table, each with some of its columns. The
 * schema is compared and created for all of them together. Compared one by
 * one, `synchronize: true` dropped the columns of each for the others, and
 * `migrate:generate` added what two of them declare twice.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  ComputedColumn,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Index,
  Inheritance,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../../src";
import { DatabaseClient } from "../../../src/DatabaseClient";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["sht_user", "sht_team"];

/** The user's table as two entities: both have `code`, each a column and an index of its own. */
function split(nickLength = 20): any[] {
  @Entity({ name: "sht_team" })
  class Team {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int" }) size!: number;
  }
  @Entity({ name: "sht_user" })
  @UniqueIndex(["code"])
  class Account {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Index() @Column({ type: "varchar", length: 40, nullable: true }) email!: string | null;
  }
  @Entity({ name: "sht_user" })
  @UniqueIndex(["code"])
  class Profile {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @Index() @Column({ type: "varchar", length: nickLength, nullable: true }) nick!: string | null;
    @ManyToOne(() => Team, () => undefined)
    @RelationColumn({ name: "team_id" })
    team!: Team;
  }
  return [Team, Account, Profile];
}

export function defineSharedTableSuite(
  label: string,
  /** Read when a connection opens, so a suite can prepare its database first. */
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: several entities mapped to one table`, () => {
    const q = (name: string) => (options().type === "mysql" ? `\`${name}\`` : `"${name}"`);
    let dir: string;

    /** Runs `statements` outside a transaction, as a SQLite migration needs. */
    async function run(statements: string[]): Promise<void> {
      const client = DatabaseClient.getInstance();
      const connection = await client.connect({ ...options(), logging: false } as any);
      try {
        for (const statement of statements) await connection.query(statement);
      } finally {
        await client.close();
      }
    }
    const dropAll = () =>
      run([
        ...TABLES.map((table) => `DROP TABLE IF EXISTS ${q(table)}`),
        ...(options().type === "postgres" ? [`DROP TYPE IF EXISTS "sht_user_state_enum"`] : []),
      ]);

    /** Boots with the entities `declared` declares, and closes after `work`. */
    async function boot(
      declared: () => any[],
      synchronize: any,
      work: (em: any, entities: any[]) => Promise<void> = async () => undefined,
    ): Promise<void> {
      let entities: any[] = [];
      const conn = await createTestConnection(
        { ...options(), synchronize, logging: false },
        () => ({ entities: (entities = declared()) }),
      );
      try {
        await work(conn.em, entities);
      } finally {
        await conn.cleanup();
      }
    }

    /** What `migrate:generate` writes into up(). */
    async function generate(declared: () => any[]): Promise<string[]> {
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
        const result: any = await cli.execute("migrate:generate");
        return result?.sql?.up ?? [];
      } finally {
        await cli.close();
      }
    }

    const id = () =>
      options().type === "postgres"
        ? "SERIAL PRIMARY KEY"
        : options().type === "mysql"
          ? "INT AUTO_INCREMENT PRIMARY KEY"
          : "INTEGER PRIMARY KEY AUTOINCREMENT";
    const userTable = (...columns: string[]) =>
      `CREATE TABLE ${q("sht_user")} (${q("id")} ${id()}, ${columns.join(", ")})`;

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-sht-"));
      await dropAll();
    }, 30000);

    afterEach(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await dropAll();
      resetMetadata();
    }, 30000);

    it("synchronize creates the table with the columns of every entity, and keeps them", async () => {
      await boot(split, true, async (em, [Team, Account, Profile]) => {
        const team = await em.save(Team, { size: 3 });
        const account = await em.save(Account, { code: "a", email: "a@x" });
        await em.update(Profile, { id: account.id }, { nick: "neo", teamId: team.id });
      });

      for (const synchronize of [true, "safe"]) {
        await boot(split, synchronize, async (em, [, Account, Profile]) => {
          expect(await em.find(Account)).toMatchObject([{ code: "a", email: "a@x" }]);
          expect(await em.find(Profile, { relations: ["team"] })).toMatchObject([
            { code: "a", nick: "neo", team: { size: 3 } },
          ]);
        });
      }
      expect(await generate(split)).toEqual([]);
    }, 60000);

    it("synchronize creates a required column that only the second entity declares", async () => {
      const declared = () => {
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40, nullable: true }) email!: string | null;
        }
        @Entity({ name: "sht_user" })
        class Profile {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) nick!: string;
        }
        return [Account, Profile];
      };

      await boot(declared, true, async (em, [Account, Profile]) => {
        await em.save(Profile, { nick: "neo" });
        expect(await em.find(Profile)).toMatchObject([{ nick: "neo" }]);
        expect(await em.find(Account)).toMatchObject([{ email: null }]);
        // By its message: Jest does not take an error of better-sqlite3 for an
        // Error once another file ran in the same worker.
        await expect(em.save(Account, { email: "a@x" })).rejects.toMatchObject({
          message: expect.stringContaining("nick"),
        });
      });
    }, 60000);

    it("synchronize drops a column that none of the entities declares", async () => {
      await run([
        userTable(
          `${q("code")} VARCHAR(20) NOT NULL`,
          `${q("email")} VARCHAR(40)`,
          `${q("nick")} VARCHAR(20)`,
          `${q("old")} INTEGER`,
        ),
        `INSERT INTO ${q("sht_user")} (${q("code")}, ${q("email")}, ${q("nick")}, ${q("old")}) VALUES ('a', 'a@x', 'neo', 1)`,
      ]);

      await boot(split, { mode: true, continueOnError: false }, async (em) => {
        const [row] = await em.query(`SELECT * FROM ${q("sht_user")}`);
        expect(row).toEqual({ id: 1, code: "a", email: "a@x", nick: "neo", team_id: null });
      });
    }, 60000);

    it("migrate:generate writes what two entities declare once, and the migration runs", async () => {
      await run([
        `CREATE TABLE ${q("sht_team")} (${q("id")} ${id()}, ${q("size")} INTEGER NOT NULL)`,
        userTable(`${q("email")} VARCHAR(40)`),
      ]);
      const declared = () => {
        const [Team] = split();
        const member = () => {
          @Entity({ name: "sht_user" })
          class Member {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40, nullable: true }) email!: string | null;
            @Index() @Column({ type: "varchar", length: 20, nullable: true }) nick!: string | null;
            @ManyToOne(() => Team, () => undefined)
            @RelationColumn({ name: "team_id" })
            team!: any;
          }
          return Member;
        };
        return [Team, member(), member()];
      };

      const up = await generate(declared);
      expect(up.length).toBeGreaterThan(0);
      expect(new Set(up).size).toBe(up.length);
      await run(up);
      expect(await generate(declared)).toEqual([]);
    }, 60000);

    it("migrate:generate creates a new table with what every entity declares", async () => {
      const up = await generate(split);
      expect(up.filter((sql) => /CREATE TABLE.*sht_user/.test(sql))).toHaveLength(1);
      await run(up);

      expect(await generate(split)).toEqual([]);
      await boot(split, false, async (em, [Team, Account, Profile]) => {
        const team = await em.save(Team, { size: 3 });
        await em.save(Profile, { code: "a", nick: "neo", team });
        expect(await em.find(Account)).toMatchObject([{ code: "a", email: null }]);
      });
    }, 60000);

    it("migrate:generate keeps the index of a column that only one entity declares", async () => {
      await boot(split, true);

      expect((await generate(split)).filter((sql) => /DROP INDEX/.test(sql))).toEqual([]);
    }, 60000);

    it("migrate:generate changes a column that only the second entity declares", async () => {
      await run(await generate(split));
      const longer = () => split(60);

      const up = await generate(longer);
      expect(up.length).toBeGreaterThan(0);
      await run(up);
      expect(await generate(longer)).toEqual([]);
    }, 60000);

    it("creates an enum column with the values of both entities, and the key of the first", async () => {
      const declared = () => {
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) code!: string;
          @Column({ type: "enum", enumValues: ["new", "active"] }) state!: string;
        }
        @Entity({ name: "sht_user" })
        class Profile {
          @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
          @Column({ type: "enum", enumValues: ["active", "hidden"] }) state!: string;
        }
        return [Account, Profile];
      };

      await boot(declared, true, async (em, [Account]) => {
        for (const state of ["new", "active", "hidden"]) await em.save(Account, { code: "a", state });
        expect(await em.count(Account)).toBe(3);
      });
      // Nor is the key that the second entity declares reported as missing.
      const lines: string[] = [];
      Logger.setOutput((message) => lines.push(message));
      try {
        await boot(declared, true);
        expect(await generate(declared)).toEqual([]);
      } finally {
        Logger.reset();
      }
      expect(lines.filter((line) => line.includes("primary key"))).toEqual([]);

      await dropAll();
      const up = await generate(declared);
      await run(up);
      await boot(declared, false, async (em, [Account]) => {
        for (const state of ["new", "active", "hidden"]) await em.save(Account, { code: "a", state });
        expect(await em.count(Account)).toBe(3);
      });
    }, 60000);

    it("creates a column generated when one entity declares it so and another reads it", async () => {
      const declared = () => {
        @Entity({ name: "sht_user" })
        class Report {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int", nullable: true }) twice!: number | null;
        }
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int" }) age!: number;
          @ComputedColumn({ expression: "age * 2", type: "int", stored: true } as any) twice!: number;
        }
        return [Report, Account];
      };
      const check = async (em: any, [Report, Account]: any[]) => {
        await em.save(Account, { age: 4 });
        expect(await em.find(Report)).toMatchObject([{ twice: 8 }]);
      };

      await boot(declared, true, check);
      expect(await generate(declared)).toEqual([]);
      await dropAll();
      await run(await generate(declared));
      await boot(declared, false, check);
    }, 60000);

    it("adds a column that two entities declare once", async () => {
      await run([userTable(`${q("code")} VARCHAR(20) NOT NULL`)]);
      const user = () => {
        @Entity({ name: "sht_user" })
        class User {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) code!: string;
          @Column({ type: "int", nullable: true }) age!: number | null;
        }
        return User;
      };
      const declared = () => [user(), user()];

      expect(await generate(declared)).toHaveLength(1);
      await boot(declared, { mode: true, continueOnError: false });
      expect(await generate(declared)).toEqual([]);
    }, 60000);

    it("creates a key that two entities declare as the first in `entities` does", async () => {
      const declared = () => {
        const [Team] = split();
        // Defined the other way round: the order of the classes does not count.
        const user = (onDelete: "CASCADE" | "SET NULL") => {
          @Entity({ name: "sht_user" })
          class User {
            @PrimaryGeneratedColumn() id!: number;
            @ManyToOne(() => Team, () => undefined, { onDelete } as any)
            @RelationColumn({ name: "team_id" })
            team!: any;
          }
          return User;
        };
        const second = user("SET NULL");
        return [Team, user("CASCADE"), second];
      };

      await boot(declared, true, async (em, [Team, User]) => {
        const team = await em.save(Team, { size: 3 });
        await em.save(User, { team });
        await em.delete(Team, { id: team.id });
        expect(await em.count(User)).toBe(0);
      });
      expect(await generate(declared)).toEqual([]);
    }, 60000);

    it("keeps a column generated that the second entity declares auto-increment", async () => {
      if (options().type !== "postgres") return;
      const declared = () => {
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
        }
        @Entity({ name: "sht_user" })
        class Profile {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int", autoIncrement: true } as any) seq!: number;
        }
        return [Account, Profile];
      };

      await boot(declared, true, async (em, [Account, Profile]) => {
        await em.save(Account, {});
        expect(await em.find(Profile)).toMatchObject([{ seq: 1 }]);
      });
    }, 60000);

    it("orders a SINGLE_TABLE hierarchy by the first of its classes", async () => {
      const declared = () => {
        @Entity({ name: "sht_user" })
        @Inheritance({ strategy: "SINGLE_TABLE" })
        @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
        class User {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 30 }) code!: string;
        }
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 10 }) code!: string;
        }
        @Entity({ name: "sht_user" })
        @DiscriminatorValue("admin")
        class Admin extends User {
          @Column({ type: "int", nullable: true }) level!: number | null;
        }
        return [Admin, Account, User];
      };

      await boot(declared, true, async (em, [Admin]) => {
        await em.save(Admin, { code: "x".repeat(30), level: 2 });
      });
      await boot(declared, { mode: true, continueOnError: false }, async (em, [Admin]) => {
        expect(await em.find(Admin)).toMatchObject([{ code: "x".repeat(30), level: 2 }]);
      });
      expect(await generate(declared)).toEqual([]);
    }, 60000);

    it("is one table when only one entity names its schema", async () => {
      if (options().type !== "postgres") return;
      const declared = () => {
        @Entity({ name: "sht_user", schema: "public" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40, nullable: true }) email!: string | null;
        }
        @Entity({ name: "sht_user" })
        class Profile {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20, nullable: true }) nick!: string | null;
        }
        return [Account, Profile];
      };

      await boot(declared, true, async (em, [Account, Profile]) => {
        const { id } = await em.save(Account, { email: "a@x" });
        await em.update(Profile, { id }, { nick: "neo" });
        expect(await em.find(Account)).toMatchObject([{ email: "a@x" }]);
      });
      await boot(declared, true, async (em, [Account, Profile]) => {
        expect(await em.find(Account)).toMatchObject([{ email: "a@x" }]);
        expect(await em.find(Profile)).toMatchObject([{ nick: "neo" }]);
      });
    }, 60000);

    it("takes a column that two entities declare differently from the first in `entities`", async () => {
      const declared = () => {
        // Defined the other way round: the order of the classes does not count.
        @Entity({ name: "sht_user" })
        class Profile {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 10, nullable: true }) code!: string | null;
        }
        @Entity({ name: "sht_user" })
        class Account {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40 }) code!: string;
        }
        return [Account, Profile];
      };
      await boot(declared, true, async (em, [Account]) => {
        await em.save(Account, { code: "x".repeat(40) });
      });

      await boot(declared, { mode: true, continueOnError: false }, async (em, [Account]) => {
        expect(await em.find(Account)).toMatchObject([{ code: "x".repeat(40) }]);
      });
      expect(await generate(declared)).toEqual([]);
    }, 60000);
  });
}
