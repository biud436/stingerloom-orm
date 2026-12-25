/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The row that save() and saveMany() return for a key the database holds in
 * another form than the item gives it.
 *
 * The row was looked up by the wrong value: save() returned null, or, for a
 * key given as a `sql` fragment, another row of the table.
 */
import "reflect-metadata";
import sql from "sql-template-tag";
import {
  Column,
  DeletedAt,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const TABLES = ["sk_slot", "sk_part", "sk_code", "sk_child", "sk_root", "sk_eager", "sk_plain", "sk_club"];

/**
 * The options of a key column, and two keys. `oneWay`: writes do not undo
 * what reads convert. `lossy`: MySQL compares the whole value with the
 * shortened one it stores, so the same item is not an update there.
 */
const KEYS: Record<string, { column: any; keys: [any, any]; oneWay?: boolean; lossy?: boolean }> = {
  "a number": { column: { type: "int" }, keys: [5, 6] },
  "a date with a time": { column: { type: "date" }, keys: [new Date(2026, 0, 2, 9, 30), new Date(2026, 0, 5, 9, 30)], lossy: true },
  "a date at the end of the day": {
    column: { type: "date" },
    keys: [new Date(2026, 0, 2, 23, 59, 59, 999), new Date(2026, 0, 5, 23, 59, 59, 999)],
    lossy: true,
  },
  "a date as text": { column: { type: "date" }, keys: ["2026-01-02", "2026-01-05"], oneWay: true },
  "a datetime with milliseconds": {
    column: { type: "datetime" },
    keys: [new Date(2026, 0, 2, 3, 4, 5, 678), new Date(2026, 0, 5, 3, 4, 5, 678)],
    lossy: true,
  },
  "a value that only reads convert": {
    column: { type: "varchar", length: 20, transformer: { from: (value: any) => `#${value}` } },
    keys: ["a", "b"],
    oneWay: true,
  },
  "a value with a transformer": {
    column: {
      type: "varchar",
      length: 20,
      transformer: { from: (value: any) => `#${value}`, to: (value: any) => String(value).replace(/^#/, "") },
    },
    keys: ["#a", "#b"],
  },
};

function declare(key: any) {
  @Entity({ name: "sk_club" })
  class Club {
    @PrimaryColumn({ type: "int" }) id!: number;
  }
  @Entity({ name: "sk_plain" })
  class Plain {
    @PrimaryColumn(key) id!: any;
    @Column({ type: "int", nullable: true }) n!: number;
  }
  @Entity({ name: "sk_eager" })
  class Eager {
    @PrimaryColumn(key) id!: any;
    @Column({ type: "int", nullable: true }) n!: number;
    @RelationColumn({ name: "club_id" })
    @ManyToOne(() => Club, (club: any) => club.id, { eager: true, nullable: true } as any)
    club!: any;
  }
  @Entity({ name: "sk_root" })
  @Inheritance({ strategy: "JOINED" })
  class Root {
    @PrimaryColumn(key) id!: any;
    @Column({ type: "int", nullable: true }) n!: number;
  }
  @Entity({ name: "sk_child" })
  @DiscriminatorValue("child")
  class Child extends Root {
    @Column({ type: "int", nullable: true }) score!: number;
  }
  return { Club, Plain, Eager, Root, Child };
}

export function defineSavedRowKeySuite(label: string, options: () => object): void {
  let conn: any;
  let em: any;
  let e: ReturnType<typeof declare>;

  async function boot(key: any) {
    conn = await createTestConnection(
      { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      () => {
        e = declare(key);
        return { entities: Object.values(e) as any[] };
      },
    );
    em = conn.em;
  }

  const isMySql = () => ["mysql", "mariadb"].includes((options() as any).type);
  const stored = (entity: any) => em.find(entity, { orderBy: { n: "ASC" } });

  afterEach(async () => {
    if (conn) for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    await conn?.cleanup();
    conn = undefined;
  });

  describe.each(Object.keys(KEYS))(`[Integration/${label}] saves a row whose key is %s`, (name) => {
    const { column, keys, oneWay, lossy } = KEYS[name];

    beforeEach(async () => {
      await boot(column);
      await em.save(e.Club, { id: 1 });
    });

    it.each(["Plain", "Eager", "Child"] as const)("save(), %s", async (entity) => {
      const other = await em.save(e[entity], { id: keys[1], n: 4 });
      const row = await em.save(e[entity], { id: keys[0], n: 3, ...(entity === "Eager" ? { club: { id: 1 } } : {}) });
      expect(row).toMatchObject({ n: 3, ...(entity === "Eager" ? { club: { id: 1 } } : {}) });
      expect([row.id, other.id]).toEqual((await stored(e[entity])).map((r: any) => r.id));
      if (!oneWay) expect(await em.save(e[entity], { ...row, n: 2 })).toMatchObject({ n: 2 });
      expect(await stored(e[entity])).toHaveLength(2);
    });

    it.each(["Plain", "Eager"] as const)("saveMany(), %s", async (entity) => {
      const rows = await em.saveMany(e[entity], [{ id: keys[0], n: 3 }, { id: keys[1], n: 4 }]);
      expect(rows).toMatchObject([{ n: 3 }, { n: 4 }]);
      expect(rows.map((row: any) => row.id)).toEqual((await stored(e[entity])).map((row: any) => row.id));
      if (lossy && isMySql()) return;
      const again = await em.saveMany(e[entity], [{ id: keys[0], n: 5 }, { id: keys[1], n: 6 }]);
      expect(again).toMatchObject([{ n: 5 }, { n: 6 }]);
      expect(again.map((row: any) => row.id)).toEqual(rows.map((row: any) => row.id));
    });
  });

  describe(`[Integration/${label}] saves a row whose key is a sql fragment`, () => {
    beforeEach(() => boot({ type: "int" }));

    it.each(["Plain", "Eager", "Child"] as const)("save(), %s", async (entity) => {
      await em.save(e[entity], { id: 1, n: 1 });
      expect(await em.save(e[entity], { id: sql`2 + 3`, n: 5 })).toMatchObject({ id: 5, n: 5 });
      expect(await em.save(e[entity], { id: sql`2 + 3`, n: 6 })).toMatchObject({ id: 5, n: 6 });
      expect(await stored(e[entity])).toMatchObject([{ id: 1, n: 1 }, { id: 5, n: 6 }]);
    });

    it("saveMany()", async () => {
      const rows = await em.saveMany(e.Plain, [{ id: 1, n: 1 }, { id: sql`2 + 3`, n: 5 }]);
      expect(rows).toMatchObject([{ id: 1, n: 1 }, { id: 5, n: 5 }]);
      const again = await em.saveMany(e.Plain, [{ id: 1, n: 2 }, { id: sql`2 + 3`, n: 6 }]);
      expect(again).toMatchObject([{ id: 1, n: 2 }, { id: 5, n: 6 }]);
    });

    it("save() of a fragment that gives a new value each time", async () => {
      await em.save(e.Plain, { id: 1, n: 1 });
      const fragments: Record<string, any> = {
        postgres: sql`CAST(2 + RANDOM() * 1000000000 AS INT)`,
        sqlite: sql`2 + ABS(RANDOM() % 1000000000)`,
      };
      const random = fragments[(options() as any).type] ?? sql`FLOOR(2 + RAND() * 1000000000)`;
      // MySQL does not report the key: the item comes back without it.
      expect(await em.save(e.Plain, { id: random, n: 5 })).toMatchObject({ n: 5 });
      expect(await stored(e.Plain)).toMatchObject([{ id: 1, n: 1 }, { n: 5 }]);
    });
  });

  describe(`[Integration/${label}] saveMany() of keys that reads convert to text`, () => {
    it("a number, in texts that end in zeros", async () => {
      await boot({ type: "int", transformer: { from: (value: any) => `No.${value}` } });
      const items = (n: number) => [1, 10, 100].map((id, i) => ({ id, n: n + i }));
      expect(await em.saveMany(e.Plain, items(1))).toMatchObject([{ id: "No.1", n: 1 }, { id: "No.10", n: 2 }, { id: "No.100", n: 3 }]);
      expect(await em.saveMany(e.Plain, items(4))).toMatchObject([{ id: "No.1", n: 4 }, { id: "No.10", n: 5 }, { id: "No.100", n: 6 }]);
    });

    it("a date, whose transformer takes the value of the driver alone", async () => {
      const isSqlite = (options() as any).type === "sqlite";
      const from = (value: any) => (isSqlite ? value : `${value.getMonth() + 1}/${value.getDate()}`);
      await boot({ type: "date", transformer: { from } });
      const items = (n: number) => [{ id: "2026-01-02", n }, { id: "2026-01-05", n: n + 1 }];
      const ids = isSqlite ? ["2026-01-02", "2026-01-05"] : ["1/2", "1/5"];
      for (const n of [1, 3]) {
        expect(await em.saveMany(e.Plain, items(n))).toMatchObject([{ id: ids[0], n }, { id: ids[1], n: n + 1 }]);
      }
    });
  });

  describe(`[Integration/${label}] saves a row whose key has a date and a datetime`, () => {
    let Slot: any;
    const now = new Date(2026, 0, 2, 9, 30, 15, 678);
    const second = new Date(2026, 0, 2, 9, 30, 15);

    beforeEach(async () => {
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          @Entity({ name: "sk_slot" })
          class Entry {
            @PrimaryColumn({ type: "date" }) day!: any;
            @PrimaryColumn({ type: "datetime" }) at!: any;
            @Column({ type: "int" }) n!: number;
            @DeletedAt() deletedAt!: Date | null;
          }
          Slot = Entry;
          return { entities: [Entry] };
        },
      );
      em = conn.em;
    });

    it("without milliseconds in the column", async () => {
      expect(await em.save(Slot, { day: now, at: now, n: 1 })).toMatchObject({ n: 1 });
    });

    it("with milliseconds in the column", async () => {
      if (isMySql()) await em.query("ALTER TABLE sk_slot MODIFY COLUMN at DATETIME(3) NOT NULL");
      await em.save(Slot, { day: second, at: second, n: 1 });
      expect(await em.save(Slot, { day: now, at: now, n: 2 })).toMatchObject({ at: now, n: 2 });
    });

    it("that is deleted already", async () => {
      if (isMySql()) await em.query("ALTER TABLE sk_slot MODIFY COLUMN at DATETIME(3) NOT NULL");
      await em.save(Slot, { day: second, at: second, n: 1 });
      const row = await em.save(Slot, { day: now, at: now, n: 2, deletedAt: second });
      expect(row?.n).not.toBe(1);
    });
  });

  describe(`[Integration/${label}] saveMany() of generated keys that only reads convert`, () => {
    let Part: any;

    async function bootCode(id: PropertyDecorator, partKey: any, eager: boolean) {
      let Code: any;
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          @Entity({ name: "sk_club" })
          class Club {
            @PrimaryColumn({ type: "int" }) id!: number;
          }
          @Entity({ name: "sk_code" })
          class Entry {
            @id id!: any;
            @Column({ type: "int" }) n!: number;
            @RelationColumn({ name: "club_id" })
            @ManyToOne(() => Club, (club: any) => club.id, { eager, nullable: true } as any)
            club!: any;
            @OneToMany(() => Piece, { mappedBy: "code", cascade: ["insert"] } as any) parts!: any[];
          }
          @Entity({ name: "sk_part" })
          class Piece {
            @PrimaryColumn({ type: "int" }) id!: number;
            @Column({ ...partKey, name: "code_id" }) codeId!: any;
            @RelationColumn({ name: "code_id" })
            @ManyToOne(() => Entry, (code: any) => code.parts, { createForeignKeyConstraints: false } as any)
            code!: any;
          }
          Code = Entry;
          Part = Piece;
          return { entities: [Club, Entry, Piece] };
        },
      );
      em = conn.em;
      return Code;
    }

    it.each([true, false])("a uuid, eager relation: %s", async (eager) => {
      const from = (value: any) => `#${value}`;
      const Code = await bootCode(PrimaryGeneratedColumn("uuid", { transformer: { from } } as any), { type: "uuid" }, eager);
      const rows = await em.saveMany(Code, [{ n: 1, parts: [{ id: 1 }] }, { n: 2, parts: [{ id: 2 }] }]);
      expect(rows).toMatchObject([{ n: 1 }, { n: 2 }]);
      expect(rows.map((row: any) => row.id)).toEqual((await stored(Code)).map((row: any) => row.id));
      const parts = await em.find(Part, { orderBy: { id: "ASC" } });
      expect(parts.map((part: any) => from(part.codeId))).toEqual(rows.map((row: any) => row.id));
    });

    it.each([true, false])("a number that converts to that of another row, eager relation: %s", async (eager) => {
      const from = (value: any) => Number(value) - 1;
      const Code = await bootCode(PrimaryGeneratedColumn({ transformer: { from } } as any), { type: "int" }, eager);
      const rows = await em.saveMany(Code, [{ n: 1 }, { n: 2 }, { n: 3 }]);
      expect(rows).toMatchObject([{ n: 1 }, { n: 2 }, { n: 3 }]);
      const ids = rows.map((row: any) => row.id + 1);
      const again = await em.saveMany(Code, ids.map((id: number, i: number) => ({ id, n: i + 4 })));
      expect(again).toMatchObject([{ n: 4 }, { n: 5 }, { n: 6 }]);
      expect(again.map((row: any) => row.id)).toEqual(rows.map((row: any) => row.id));
    });
  });
}
