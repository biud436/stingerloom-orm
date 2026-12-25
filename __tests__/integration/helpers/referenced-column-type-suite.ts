/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The type of a join column that references another column than the key.
 *
 * It was created with the type of the target's primary key, so the servers
 * refused the foreign key to a varchar or uuid column, and a bigint did not
 * fit in it.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  SchemaDiff,
  UniqueIndex,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const TYPES = [
  ["uuid", { type: "uuid" }, "0190a5d0-0000-7000-8000-000000000001"],
  ["varchar", { type: "varchar", length: 40 }, "007"],
  ["long varchar", { type: "varchar", length: 40 }, "a value of more than 11 letters"],
  ["char", { type: "char", length: 3 }, "KOR"],
  ["bigint", { type: "bigint" }, "5000000000"],
  ["int", { type: "int" }, 7],
  ["decimal", { type: "decimal", precision: 20, scale: 4 }, "12.3456"],
] as const;

export function defineReferencedColumnTypeSuite(label: string, options: () => object): void {
  describe.each(TYPES)(`[Integration/${label}] a relation that references a %s column`, (_, column, value) => {
    let conn: any;
    let em: any;
    let e: any;

    type Style = "referencedColumn" | "references" | "joinColumn" | "type";

    /** `withRelation`: whether Cat declares the relation yet. */
    async function boot(style: Style, withRelation = true) {
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          @Entity({ name: "rct_owner" })
          @UniqueIndex(["code"])
          class Owner {
            @PrimaryGeneratedColumn() id!: number;
            @Column(column as any) code!: any;
          }
          @Entity({ name: "rct_cat" })
          class Cat {
            @PrimaryColumn({ type: "int" }) id!: number;
            owner!: any;
          }
          if (withRelation) {
            const relation: any = { nullable: true };
            if (style === "references" || style === "joinColumn") relation.references = "code";
            if (style === "joinColumn") relation.joinColumn = "owner_code";
            ManyToOne(() => Owner, (owner: any) => owner.id, relation)(Cat.prototype, "owner");
            if (style === "referencedColumn") {
              RelationColumn({ name: "owner_code", referencedColumn: "code" })(Cat.prototype, "owner");
            } else if (style === "type") {
              RelationColumn({ name: "owner_code", type: column.type, referencedColumn: "code" })(Cat.prototype, "owner");
            } else if (style === "references") {
              RelationColumn({ name: "owner_code" })(Cat.prototype, "owner");
            }
          }
          e = { Owner, Cat };
          return { entities: [Owner, Cat] as any[] };
        },
      );
      em = conn.em;
    }

    async function saveAndLoad() {
      const owner = await em.save(e.Owner, { code: value });
      await em.save(e.Cat, { id: 1, owner });
      const [cat] = await em.find(e.Cat, { relations: ["owner"] });
      expect(cat.owner).toMatchObject({ id: owner.id });
      const [row] = await em.query("SELECT owner_code FROM rct_cat");
      // PostgreSQL pads a CHAR with blanks.
      expect(String(row.owner_code).trimEnd()).toBe(String(value));
    }

    afterEach(async () => {
      for (const table of ["rct_cat", "rct_owner"]) await em.query(`DROP TABLE IF EXISTS ${table}`);
      await conn.cleanup();
    });

    it.each(["referencedColumn", "references", "joinColumn", "type"] as const)("stores its value, declared with %s", async (style) => {
      await boot(style);
      await saveAndLoad();
    });

    // An in-memory database is gone with its connection.
    const onServer = (options() as any).type === "sqlite" ? it.skip : it;
    onServer.each(["referencedColumn", "joinColumn"] as const)("adds the column to an existing table, %s", async (style) => {
      await boot(style, false);
      await conn.cleanup();
      await boot(style);
      await saveAndLoad();
      await conn.cleanup();
      await boot(style);
      const [row] = await em.query("SELECT owner_code FROM rct_cat");
      expect(String(row.owner_code)).toBe(String(value));
    });
  });

  const { type: dialect } = options() as any;
  const varchar = (length: number) => ({ type: "varchar", length });

  describe(`[Integration/${label}] an existing join column of a relation that references another column`, () => {
    let conn: any;

    /** Starts with these columns; `existing` declares the join column as an earlier version created it. */
    async function boot(key: any, code: any, relationColumn: object, existing?: any) {
      await conn?.cleanup();
      conn = await createTestConnection(
        {
          ...options(),
          synchronize: { mode: true, continueOnError: false, failOnDestructiveChange: true },
          logging: false,
        } as any,
        () => {
          const asBefore: PropertyDecorator = existing
            ? Column({ ...existing, name: "owner_code", nullable: true })
            : () => undefined;
          @Entity({ name: "rct_owner" })
          @UniqueIndex(["code"])
          class Owner {
            @PrimaryColumn(key) id!: any;
            @Column(code) code!: any;
          }
          @Entity({ name: "rct_cat" })
          class Cat {
            @PrimaryColumn({ type: "int" }) id!: number;
            @asBefore ownerCode!: any;
            @RelationColumn({ name: "owner_code", referencedColumn: "code", ...relationColumn })
            @ManyToOne(() => Owner, (owner: any) => owner.id, { nullable: true } as any)
            owner!: any;
          }
          return { entities: [Owner, Cat] as any[] };
        },
      );
    }

    async function joinColumn(): Promise<string> {
      const [column] = await conn.em.query(
        "SELECT data_type AS type, character_maximum_length AS size, is_nullable AS nullable " +
          "FROM information_schema.columns WHERE table_name = 'rct_cat' AND column_name = 'owner_code'",
      );
      const type = column.type.replace("character varying", "varchar");
      return `${type}${column.size ? `(${column.size})` : ""}${column.nullable === "NO" ? " not null" : ""}`;
    }

    afterEach(async () => {
      for (const table of ["rct_cat", "rct_owner"]) await conn.em.query(`DROP TABLE IF EXISTS ${table}`);
      await conn.cleanup();
      conn = undefined;
    });

    // An in-memory database is gone with its connection, so the older table is made by hand.
    if (dialect === "sqlite") {
      it.each([
        [varchar(10), "VARCHAR(36)", 0],
        [varchar(40), "VARCHAR(36)", 1],
        [{ type: "uuid" }, "VARCHAR(255)", 0],
        [{ type: "int" }, "VARCHAR(36)", 1],
      ])("for %j, a %s is reported %i times", async (code, existing, changes) => {
        await boot(varchar(36), code, {});
        await conn.em.query("DROP TABLE rct_cat");
        await conn.em.query(`CREATE TABLE rct_cat (id INTEGER PRIMARY KEY, owner_code ${existing})`);
        const runner = { query: (sql: string) => conn.em.query(sql) };
        const diff = await new SchemaDiff().diff(conn.options.entities, runner as any, "sqlite");
        expect(diff.alterColumns).toHaveLength(changes);
      });
      return;
    }

    const kept: [string, any, any, any, string][] = [
      ["of the longer key", varchar(36), varchar(10), varchar(36), "varchar(36)"],
      ["of a CHAR key", { type: "char", length: 36 }, varchar(10), { type: "char", length: 36 }, "char(36)"],
    ];
    if (dialect === "postgres") {
      kept[1][4] = "character(36)";
      kept.push(
        ["of a text key", { type: "text" }, varchar(40), { type: "text" }, "text"],
        ["of a text key, for a char", { type: "text" }, { type: "char", length: 3 }, { type: "text" }, "text"],
        ["of a bigint key", { type: "bigint" }, { type: "int" }, { type: "bigint" }, "bigint"],
      );
    } else {
      const char36 = { type: "char", length: 36 };
      kept.push(
        ["of a uuid key", { type: "uuid" }, varchar(10), char36, "char(36)"],
        ["for a uuid", varchar(255), { type: "uuid" }, varchar(255), "varchar(255)"],
      );
    }

    it.each(kept)("stays when it is wider: %s", async (_, key, code, existing, type) => {
      await boot(key, code, {}, existing);
      expect(await joinColumn()).toBe(type);
      await boot(key, code, {});
      expect(await joinColumn()).toBe(type);
    });

    it("keeps its type when it becomes nullable", async () => {
      await boot(varchar(36), varchar(10), { nullable: false }, varchar(36));
      await conn.em.query(
        dialect === "postgres"
          ? "ALTER TABLE rct_cat ALTER COLUMN owner_code SET NOT NULL"
          : "ALTER TABLE rct_cat MODIFY owner_code VARCHAR(36) NOT NULL",
      );
      expect(await joinColumn()).toBe("varchar(36) not null");
      await boot(varchar(36), varchar(10), {});
      expect(await joinColumn()).toBe("varchar(36)");
    });

    it.each([
      ["a declared one of the length of a number", { type: "int", length: 11 }, { type: "varchar" }, 11],
      ["one of the length of the key", varchar(10), {}, 10],
    ])("is widened: %s", async (_, key, relationColumn, length) => {
      await boot(key, varchar(40), relationColumn, varchar(length));
      expect(await joinColumn()).toBe(`varchar(${length})`);
      await boot(key, varchar(40), relationColumn);
      expect(await joinColumn()).toBe("varchar(40)");
    });
  });
}
