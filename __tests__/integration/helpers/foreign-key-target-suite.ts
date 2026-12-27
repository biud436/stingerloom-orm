/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What `migrate:generate` promises on every database for a relation that
 * references another table or column than before: the constraint it had goes,
 * so a row has to satisfy the declared one only, and down() brings it back.
 *
 * A constraint's name holds the table it references. The diff compares by
 * name, so it added the new constraint next to the old one, and every row
 * had to exist in both tables.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Column,
  Entity,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../../src";
import { DefaultNamingStrategy } from "../../../src/core/generators/NamingStrategy";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { MigrationCli } from "../../../src/migration/MigrationCli";
import { createTestConnection, resetMetadata } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["fktg_post", "fktg_user", "fktg_member", "fktg_badge", "fktg_seat", "fktg_desk"];

const naming = new DefaultNamingStrategy();
const nameOf = (columns: string, table: string) => naming.foreignKeyName("fktg_post", columns, table);

type Target = "user" | "member" | "badge";

/** A post whose owner is a row of `target`, by its key or by `references`. */
function posts(target: Target, column = "owner_id", references?: string) {
  return (): any[] => {
    @Entity({ name: "fktg_user" })
    @UniqueIndex(["badge"])
    class User {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "int" }) badge!: number;
    }
    @Entity({ name: "fktg_member" })
    class Member {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "int" }) badge!: number;
    }
    @Entity({ name: "fktg_badge" })
    class Badge {
      @PrimaryColumn({ type: "varchar", length: 12 }) id!: string;
    }
    const Target = { user: User, member: Member, badge: Badge }[target];

    @Entity({ name: "fktg_post" })
    class Post {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => Target as any, () => undefined)
      @RelationColumn({ name: column, ...(references ? { referencedColumn: references } : {}) })
      owner!: any;
    }
    return [User, Member, Badge, Post];
  };
}

/** A post that references a row of `target` by both columns of its key. */
function placed(target: "seat" | "desk") {
  return (): any[] => {
    @Entity({ name: "fktg_seat" })
    class Seat {
      @PrimaryColumn({ type: "int" }) room!: number;
      @PrimaryColumn({ type: "int" }) no!: number;
    }
    @Entity({ name: "fktg_desk" })
    class Desk {
      @PrimaryColumn({ type: "int" }) room!: number;
      @PrimaryColumn({ type: "int" }) no!: number;
    }
    const Target = { seat: Seat, desk: Desk }[target];

    @Entity({ name: "fktg_post" })
    class Post {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => Target as any, () => undefined)
      @RelationColumn([
        { name: "place_room", referencedColumn: "room" },
        { name: "place_no", referencedColumn: "no" },
      ])
      place!: any;
    }
    return [Seat, Desk, Post];
  };
}

export function defineForeignKeyTargetSuite(
  label: string,
  /** Read when a connection opens, so a suite can prepare its database first. */
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: migrate:generate for a relation that references something else`, () => {
    const type = () => options().type;
    const q = (name: string) => (type() === "mysql" ? `\`${name}\`` : `"${name}"`);
    let dir: string;
    let namingStrategy: DefaultNamingStrategy | undefined;
    const settings = () => ({ ...options(), ...(namingStrategy ? { namingStrategy } : {}) });

    /** Runs statements one by one, outside a transaction of the ORM's. */
    async function run(statements: string[]): Promise<any> {
      resetMetadata();
      const conn = await createTestConnection(
        { ...options(), synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
      try {
        const connection = await DatabaseClient.getInstance().getConnection();
        let last: any;
        for (const statement of statements) last = await connection.query(statement);
        return last?.rows ?? last?.results ?? last;
      } finally {
        await conn.cleanup();
      }
    }

    const dropAll = () => run(TABLES.map((table) => `DROP TABLE IF EXISTS ${q(table)}`));

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-fktg-"));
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
        { ...settings(), synchronize: { mode: true, continueOnError: false }, logging: false },
        () => ({ entities: declared() }),
      );
      await booted.cleanup();
    }

    async function generate(
      declared: () => any[],
    ): Promise<{ up: string[]; down: string[]; file: string }> {
      resetMetadata();
      const cli = new MigrationCli([], {
        ...settings(),
        entities: declared(),
        synchronize: false,
        logging: false,
      } as any);
      await cli.connect();
      cli.setGenerateOptions({ outputDir: path.join(dir, "migrations") });
      try {
        const result = (await cli.execute("migrate:generate")) as any;
        return {
          ...result.sql,
          file: result.filePath ? fs.readFileSync(result.filePath, "utf8") : "",
        };
      } finally {
        await cli.close();
      }
    }

    const NOTHING = { up: [], down: [], file: "" };

    /** The foreign keys of the post table, as `columns -> table(columns)`. */
    async function foreignKeys(): Promise<string[]> {
      const rows: any[] = await run([
        type() === "postgres"
          ? `SELECT conname AS id, a.attname::text AS col, r.relname::text AS ref, f.attname::text AS ref_col FROM pg_constraint c CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(num, ref_num, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num JOIN pg_attribute f ON f.attrelid = c.confrelid AND f.attnum = k.ref_num JOIN pg_class r ON r.oid = c.confrelid WHERE c.contype = 'f' AND c.conrelid = 'fktg_post'::regclass ORDER BY conname, k.ord`
          : type() === "mysql"
            ? `SELECT CONSTRAINT_NAME AS id, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS ref, REFERENCED_COLUMN_NAME AS ref_col FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fktg_post' AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`
            : `SELECT id, "from" AS col, "table" AS ref, "to" AS ref_col FROM pragma_foreign_key_list('fktg_post') ORDER BY id, seq`,
      ]);
      const byId = new Map<unknown, { columns: any[]; table: string; to: any[] }>();
      for (const row of rows) {
        const key = byId.get(row.id) ?? { columns: [] as any[], table: row.ref, to: [] as any[] };
        key.columns.push(row.col);
        key.to.push(row.ref_col);
        byId.set(row.id, key);
      }
      return [...byId.values()]
        .map((key) => `${key.columns.join(",")} -> ${key.table}(${key.to.join(",")})`)
        .sort();
    }

    /** `before` to `after` and back, with the keys each leaves behind. */
    async function changes(before: () => any[], after: () => any[], from: string, to: string) {
      await synchronize(before);
      expect(await foreignKeys()).toEqual([from]);
      const migration = await generate(after);

      await run(migration.up);
      expect(await foreignKeys()).toEqual([to]);
      expect(await generate(after)).toEqual(NOTHING);

      await run(migration.down);
      expect(await foreignKeys()).toEqual([from]);
      expect(await generate(before)).toEqual(NOTHING);
      return migration;
    }

    /** The post table with a constraint to each of `keys`, by the name given. */
    async function postTableWith(keys: Array<[name: string, table: string]>): Promise<void> {
      await synchronize(posts("member"));
      const id =
        type() === "postgres"
          ? "SERIAL PRIMARY KEY"
          : type() === "mysql"
            ? "INT AUTO_INCREMENT PRIMARY KEY"
            : "INTEGER PRIMARY KEY AUTOINCREMENT";
      await run([
        `DROP TABLE ${q("fktg_post")}`,
        `CREATE TABLE ${q("fktg_post")} (${q("id")} ${id}, ${q("owner_id")} INTEGER NULL, ${keys
          .map(
            ([name, table]) =>
              `CONSTRAINT ${q(name)} FOREIGN KEY (${q("owner_id")}) REFERENCES ${q(table)} (${q("id")})`,
          )
          .join(", ")})`,
      ]);
    }

    it("another table", async () => {
      const { up, file } = await changes(
        posts("user"),
        posts("member"),
        "owner_id -> fktg_user(id)",
        "owner_id -> fktg_member(id)",
      );

      if (type() !== "sqlite") {
        expect(file).toContain(
          `// ${nameOf("owner_id", "fktg_user")}: no entity declares it any more, and ${nameOf("owner_id", "fktg_member")} is on the same columns`,
        );
      }
      await run(up);
      await run([
        `INSERT INTO ${q("fktg_member")} (${q("id")}, ${q("badge")}) VALUES (5, 1)`,
        `INSERT INTO ${q("fktg_post")} (${q("owner_id")}) VALUES (5)`,
      ]);
    }, 120000);

    it("another table whose key has another type", async () => {
      await changes(
        posts("user"),
        posts("badge"),
        "owner_id -> fktg_user(id)",
        "owner_id -> fktg_badge(id)",
      );
    }, 120000);

    it("another column of the same table", async () => {
      await changes(
        posts("user"),
        posts("user", "owner_id", "badge"),
        "owner_id -> fktg_user(id)",
        "owner_id -> fktg_user(badge)",
      );
    }, 120000);

    it("another table, by a key over several columns", async () => {
      await changes(
        placed("seat"),
        placed("desk"),
        "place_room,place_no -> fktg_seat(room,no)",
        "place_room,place_no -> fktg_desk(room,no)",
      );
    }, 120000);

    it("another table, by a column that is renamed too", async () => {
      await changes(
        posts("user"),
        posts("member", "ownerId"),
        "owner_id -> fktg_user(id)",
        "ownerId -> fktg_member(id)",
      );
    }, 120000);

    it("the same table, by a renamed column: one constraint, not two", async () => {
      await changes(
        posts("user"),
        posts("user", "ownerId"),
        "owner_id -> fktg_user(id)",
        "ownerId -> fktg_user(id)",
      );
    }, 120000);

    it("drops a constraint an earlier migration left next to the declared one", async () => {
      await postTableWith([
        [nameOf("owner_id", "fktg_user"), "fktg_user"],
        [nameOf("owner_id", "fktg_member"), "fktg_member"],
      ]);

      const { up, down } = await generate(posts("member"));

      await run(up);
      expect(await foreignKeys()).toEqual(["owner_id -> fktg_member(id)"]);
      expect(await generate(posts("member"))).toEqual(NOTHING);
      await run(down);
      expect(await foreignKeys()).toEqual([
        "owner_id -> fktg_member(id)",
        "owner_id -> fktg_user(id)",
      ]);
    }, 120000);

    it("leaves a constraint named by hand alone", async () => {
      await postTableWith([
        ["posts_owner_by_hand", "fktg_user"],
        [nameOf("owner_id", "fktg_member"), "fktg_member"],
      ]);

      expect(await generate(posts("member"))).toEqual(NOTHING);
    }, 60000);

    /** Another entity of the post table, which declares no relation. */
    function withoutOwner(): any {
      @Entity({ name: "fktg_post" })
      class PostId {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "int", nullable: true, name: "owner_id" }) ownerId!: number | null;
      }
      return PostId;
    }

    it.each(["first", "last"])(
      "another table, when an entity without the relation is mapped to the table too (%s)",
      async (place) => {
        await synchronize(posts("user"));
        const both = () => {
          const [User, Member, Badge, Post] = posts("member")();
          const mapped = place === "first" ? [withoutOwner(), Post] : [Post, withoutOwner()];
          return [User, Member, Badge, ...mapped];
        };

        const { up, down } = await generate(both);
        await run(up);
        // SQLite recreates the table from the last entity, which declares no
        // foreign key: the one the table had comes along.
        expect(await foreignKeys()).toEqual([
          type() === "sqlite" && place === "last"
            ? "owner_id -> fktg_user(id)"
            : "owner_id -> fktg_member(id)",
        ]);
        await run(down);
        expect(await foreignKeys()).toEqual(["owner_id -> fktg_user(id)"]);
      },
      120000,
    );

    it("another table, by the same relation of two entities", async () => {
      const both = (target: Target) => () => {
        const [User, Member, Badge, Post] = posts(target)();
        const Target = { user: User, member: Member, badge: Badge }[target];
        @Entity({ name: "fktg_post" })
        class PostSummary {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => Target, () => undefined)
          @RelationColumn({ name: "owner_id" })
          owner!: any;
        }
        return [User, Member, Badge, Post, PostSummary];
      };
      await synchronize(both("user"));

      const { up } = await generate(both("member"));

      // Both entities list the new constraint; one statement adds it.
      await run([...new Set(up)]);
      expect(await foreignKeys()).toEqual(["owner_id -> fktg_member(id)"]);
    }, 120000);

    describe("with a naming strategy that leaves the referenced table out", () => {
      class ShortNames extends DefaultNamingStrategy {
        foreignKeyName(table: string, column: string): string {
          return `fk_${table}_${column}`;
        }
      }
      beforeEach(() => {
        namingStrategy = new ShortNames();
      });
      afterEach(() => {
        namingStrategy = undefined;
      });

      it("another table", async () => {
        await changes(
          posts("user"),
          posts("member"),
          "owner_id -> fktg_user(id)",
          "owner_id -> fktg_member(id)",
        );
      }, 120000);

      it("leaves the constraint of another relation on the same column", async () => {
        await postTableWith([["fk_fktg_post_owner_id", "fktg_member"]]);
        const both = () => {
          const [User, Member, Badge, Post] = posts("member")();
          @Entity({ name: "fktg_post" })
          class UserPost {
            @PrimaryGeneratedColumn() id!: number;
            @ManyToOne(() => User, () => undefined)
            @RelationColumn({ name: "owner_id" })
            owner!: any;
          }
          return [User, Member, Badge, UserPost, Post];
        };

        const { up } = await generate(both);
        expect(up.filter((statement) => /DROP (CONSTRAINT|FOREIGN KEY)/.test(statement))).toEqual([]);
      }, 60000);
    });

    it("leaves a constraint another entity of the table declares", async () => {
      await postTableWith([
        [nameOf("owner_id", "fktg_user"), "fktg_user"],
        [nameOf("owner_id", "fktg_member"), "fktg_member"],
      ]);

      const both = () => {
        const [User, Member, Badge, Post] = posts("member")();
        @Entity({ name: "fktg_post" })
        class UserPost {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => User, () => undefined)
          @RelationColumn({ name: "owner_id" })
          owner!: any;
        }
        return [User, Member, Badge, Post, UserPost];
      };
      expect(await generate(both)).toEqual(NOTHING);
    }, 60000);
  });
}
