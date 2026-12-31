/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A write buffer holds one object per row: never one object for two rows,
 * whatever their keys look like, and never one that is not the row a read
 * asked for. What it removes and updates in bulk are the rows it holds, too.
 */
import "reflect-metadata";
import {
  Column,
  DeletedAt,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  Version,
} from "../../../src";
import { ColumnTypeRegistry } from "../../../src/core/ColumnTypeRegistry";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = [
  "bid_line", "bid_order", "bid_post", "bid_author", "bid_box_item", "bid_box",
  "bid_moment", "bid_binary", "bid_pair", "bid_code", "bid_counter", "bid_user", "bid_member",
];

/** A BLOB cannot be a key on MySQL. */
const BINARY = "bid_binary_key";

/** A key that is an object, stored as text. */
class Code {
  constructor(readonly text: string) {}
}

function defineEntities() {
  @Entity({ name: "bid_moment" })
  class Moment {
    @PrimaryColumn({ type: "datetime" }) at!: Date;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "bid_binary" })
  class Binary {
    @PrimaryColumn({ type: BINARY as any }) id!: Buffer;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "bid_pair" })
  class Pair {
    @PrimaryColumn({ type: "varchar", length: 40 }) a!: string;
    @PrimaryColumn({ type: "varchar", length: 40 }) b!: string;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "bid_code" })
  class Coded {
    @PrimaryColumn({
      type: "varchar",
      length: 20,
      transformer: { to: (code: any) => code?.text ?? code, from: (text: any) => new Code(text) },
    })
    code!: Code;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "bid_author" })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @Column({ type: "varchar", length: 20, nullable: true }) email!: string | null;
    @DeletedAt() deletedAt!: Date | null;
  }

  @Entity({ name: "bid_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) title!: string;
    @ManyToOne(() => Author, () => undefined)
    @RelationColumn({ name: "author_id", type: "int", nullable: true })
    author!: any;
  }

  @Entity({ name: "bid_order" })
  class Order {
    @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "varchar", length: 20 }) label!: string;
    @Column({ type: "varchar", length: 20, nullable: true }) note!: string | null;
    @OneToMany(() => Line, { mappedBy: "order", cascade: ["insert", "update", "delete"] }) lines!: any[];
  }

  @Entity({ name: "bid_line" })
  class Line {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) product!: string;
    @ManyToOne(() => Order, (order) => order.lines)
    @RelationColumn({ name: "order_code", type: "varchar", length: 20 })
    order!: any;
  }

  @Entity({ name: "bid_box" })
  class Box {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @OneToMany(() => BoxItem, { mappedBy: "box", cascade: true }) items!: any[];
  }

  /** The key has two columns, so a moved item is matched by both. */
  @Entity({ name: "bid_box_item" })
  class BoxItem {
    @PrimaryColumn({ type: "varchar", length: 20 }) shelf!: string;
    @PrimaryColumn({ type: "int" }) no!: number;
    @ManyToOne(() => Box, (box) => box.items)
    @RelationColumn({ name: "box_id", type: "int", nullable: true })
    box!: any;
  }

  @Entity({ name: "bid_counter" })
  class Counter {
    @PrimaryColumn({ type: "bigint", bigintMode: "string" }) id!: any;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @Column({ type: "decimal", precision: 10, scale: 2, nullable: true }) price!: any;
    @Column({ type: "int", default: 0 }) hits!: number;
    @Version() version!: number;
  }

  return { Moment, Binary, Pair, Coded, Author, Post, Order, Line, Box, BoxItem, Counter };
}

/** Two classes of one name, as in two modules of an application. */
function defineUsers() {
  const first = (() => {
    @Entity({ name: "bid_user" })
    class User {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "varchar", length: 20 }) login!: string;
    }
    return User;
  })();
  const second = (() => {
    @Entity({ name: "bid_member" })
    class User {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type: "varchar", length: 20 }) nick!: string;
    }
    return User;
  })();
  return { Account: first as any, Member: second as any };
}

export function defineBufferIdentitySuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[${label}] the rows a write buffer holds`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities> & ReturnType<typeof defineUsers>;
    const isMySql = (): boolean => connection().type === "mysql";

    beforeAll(async () => {
      const first = await createTestConnection({ ...connection(), synchronize: false, logging: false }, () => ({
        entities: [],
      }));
      for (const table of TABLES) await dropTestTable(table);
      await first.cleanup();
      ColumnTypeRegistry.getInstance().register(BINARY, { mysql: "VARBINARY(16)", postgres: "BYTEA", sqlite: "BLOB" });
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = { ...defineEntities(), ...defineUsers() };
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
      if (isMySql()) await em.query("ALTER TABLE bid_moment MODIFY COLUMN at DATETIME(3) NOT NULL");
    }, 60000);

    afterAll(async () => {
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
      ColumnTypeRegistry.getInstance().unregister(BINARY);
    }, 60000);

    describe("are told apart by their keys", () => {
      const at = (ms: number) => new Date(Date.UTC(2026, 0, 2, 3, 4, 5, ms));
      const keys: Array<[string, () => any, object, object]> = [
        ["dates a millisecond apart", () => E.Moment, { at: at(1) }, { at: at(2) }],
        ["binary keys that are no text", () => E.Binary, { id: Buffer.from([0xff, 1]) }, { id: Buffer.from([0xfe, 1]) }],
        ["text that holds a separator", () => E.Pair, { a: "x,b=y", b: "z" }, { a: "x", b: "y,b=z" }],
        ["text that holds an escape", () => E.Pair, { a: "x\\", b: "z" }, { a: "x", b: "\\z" }],
        ["keys that are objects", () => E.Coded, { code: new Code("a") }, { code: new Code("b") }],
      ];
      it.each(keys)("%s", async (_name, entity, first, second) => {
        await em.save(entity(), { ...first, label: "first" });
        await em.save(entity(), { ...second, label: "second" });
        const buffer = em.buffer();
        const one = await buffer.findOne(entity(), { where: first });
        const two = await buffer.findOne(entity(), { where: second });
        expect([one.label, two.label]).toEqual(["first", "second"]);
        expect(await buffer.findOne(entity(), { where: first })).toBe(one);

        two.label = "changed";
        await buffer.flush();
        expect((await em.findOne(entity(), { where: first })).label).toBe("first");
        expect((await em.findOne(entity(), { where: second })).label).toBe("changed");
        await em.delete(entity(), first);
        await em.delete(entity(), second);
      });

      it("the class, when another module has one of the same name", async () => {
        const { id } = await em.save(E.Account, { login: "kim" });
        expect((await em.save(E.Member, { nick: "lee" })).id).toBe(id);
        const buffer = em.buffer();
        const account = await buffer.findOne(E.Account, { where: { id } });
        const [member] = await buffer.find(E.Member, {});
        expect(member).toBeInstanceOf(E.Member);
        expect([account.login, member.nick]).toEqual(["kim", "lee"]);
        expect(await buffer.findOne(E.Member, { where: { id } })).toBe(member);
      });

      it("a reference to a binary key", async () => {
        const id = Buffer.from([7, 8]);
        await em.save(E.Binary, { id, label: "x" });
        const buffer = em.buffer();
        const reference = buffer.getReference(E.Binary, id);
        expect(await buffer.findOne(E.Binary, { where: { id } })).toBe(reference);
        expect(reference.label).toBe("x");
        buffer.detachByPk(E.Binary, Buffer.from([7, 8]));
        expect(await buffer.findOne(E.Binary, { where: { id } })).not.toBe(reference);
      });
    });

    describe("answer a read only when they hold all of it", () => {
      const seed = async (): Promise<{ author: any; post: any }> => {
        const author = await em.save(E.Author, { name: "kim", email: "kim@a.test" });
        return { author, post: await em.save(E.Post, { title: "p", author }) };
      };

      it("not a relation read with a select of its own", async () => {
        const { author, post } = await seed();
        const buffer = em.buffer();
        const held = await buffer.findOne(E.Post, {
          where: { id: post.id },
          relations: { author: { select: ["id", "name"] } },
        });
        expect(held.author.name).toBe("kim");
        expect(held.author.email).toBeUndefined();

        const read = await buffer.findOne(E.Author, { where: { id: author.id } });
        expect(read.email).toBe("kim@a.test");
        expect(read).toBe(held.author);
        expect((await buffer.flush()).updates).toBe(0);
      });

      it("and a change to such a relation is written", async () => {
        const { author, post } = await seed();
        const buffer = em.buffer();
        const held = await buffer.findOne(E.Post, {
          where: { id: post.id },
          relations: { author: { select: ["id", "name"] } },
        });
        held.author.name = "lee";
        expect((await buffer.flush()).updates).toBe(1);
        expect(await em.findOne(E.Author, { where: { id: author.id } })).toMatchObject({
          name: "lee",
          email: "kim@a.test",
        });
      });

      it("and a reference takes the columns such a relation read", async () => {
        const { author, post } = await seed();
        const buffer = em.buffer();
        const reference = buffer.getReference(E.Author, author.id);
        const held = await buffer.findOne(E.Post, {
          where: { id: post.id },
          relations: { author: { select: ["id", "name"] } },
        });
        expect(held.author).toBe(reference);
        expect(reference.name).toBe("kim");
        expect((await buffer.findOne(E.Author, { where: { id: author.id } })).email).toBe("kim@a.test");
      });

      it("not a soft-deleted relation read with withDeleted", async () => {
        const { author, post } = await seed();
        await em.softDelete(E.Author, { id: author.id });
        const buffer = em.buffer();
        const held = await buffer.findOne(E.Post, {
          where: { id: post.id },
          relations: { author: { withDeleted: true } },
        });
        expect(held.author.name).toBe("kim");
        expect(await buffer.findOne(E.Author, { where: { id: author.id } })).toBeNull();
      });
    });

    describe("make room for a new row with their key", () => {
      const orderOf = (code: string): Promise<any> =>
        em.findOne(E.Order, { where: { code }, relations: ["lines"] });
      const seed = (code: string): Promise<any> =>
        em.save(E.Order, { code, label: "old", note: "old", lines: [{ product: "old" }] });
      const order = (code: string, products: string[] = []): any =>
        Object.assign(new E.Order(), {
          code,
          label: "new",
          lines: products.map((product) => Object.assign(new E.Line(), { product })),
        });

      it("when remove() and persist() name one key", async () => {
        await seed("r1");
        const buffer = em.buffer();
        buffer.remove(await buffer.findOne(E.Order, { where: { code: "r1" } }));
        const next = order("r1", ["new"]);
        buffer.persist(next);
        expect(buffer.preview().map((entry: any) => `${entry.action} ${entry.entity}`).slice(0, 2)).toEqual([
          "delete Order",
          "insert Order",
        ]);
        expect(await buffer.flush()).toEqual({ inserts: 2, updates: 0, deletes: 2 });

        const stored = await orderOf("r1");
        expect(stored).toMatchObject({ label: "new", note: null });
        expect(stored.lines.map((line: any) => line.product)).toEqual(["new"]);
        expect(await buffer.findOne(E.Order, { where: { code: "r1" } })).toBe(next);
        next.label = "newer";
        await buffer.flush();
        expect((await orderOf("r1")).label).toBe("newer");
      });

      it("when the new row is queued as data", async () => {
        await seed("r2");
        const buffer = em.buffer();
        buffer.remove(await buffer.findOne(E.Order, { where: { code: "r2" } }));
        buffer.save(E.Order, { code: "r2", label: "new" });
        await buffer.flush();
        expect(await orderOf("r2")).toMatchObject({ label: "new", note: null, lines: [] });
      });

      it("with the rows that reference the removed one, which are removed too", async () => {
        await seed("r3");
        const buffer = em.buffer({ cascade: { remove: false } });
        const held = await buffer.findOne(E.Order, { where: { code: "r3" }, relations: ["lines"] });
        buffer.remove(held.lines[0]);
        buffer.remove(held);
        buffer.persist(order("r3", ["new"]));
        await buffer.flush();
        expect((await orderOf("r3")).lines.map((line: any) => line.product)).toEqual(["new"]);
      });

      it("and come back when that flush fails", async () => {
        await seed("r4");
        const buffer = em.buffer();
        const held = await buffer.findOne(E.Order, { where: { code: "r4" } });
        buffer.remove(held);
        const next = order("r4");
        buffer.persist(next);
        const stop = jest.fn(() => {
          throw new Error("listener");
        });
        buffer.onFlushEvent("postInsert", stop);
        await expect(buffer.flush()).rejects.toThrow("listener");
        expect(await orderOf("r4")).toMatchObject({ label: "old", lines: [{ product: "old" }] });

        stop.mockImplementation((() => undefined) as any);
        await buffer.flush();
        expect(await orderOf("r4")).toMatchObject({ label: "new", lines: [] });
      });

      it("while the other removed rows still go last", async () => {
        await seed("r5");
        await seed("r6");
        const buffer = em.buffer();
        const events: string[] = [];
        buffer.onFlushEvent("preInsert", ({ instance }: any) => events.push(`insert ${instance.code}`));
        buffer.onFlushEvent("preDelete", ({ entity, criteria }: any) => {
          if (entity === E.Order) events.push(`delete ${criteria.code}`);
        });
        for (const code of ["r5", "r6"]) buffer.remove(await buffer.findOne(E.Order, { where: { code } }));
        buffer.persist(order("r5"));
        await buffer.flush();
        expect(events).toEqual(["delete r5", "insert r5", "delete r6"]);
        expect([await orderOf("r5"), await orderOf("r6")]).toEqual([expect.anything(), null]);
      });
    });

    it("keep a row with a composite key that moves to another parent as a new object", async () => {
      const from = await em.save(E.Box, { name: "from", items: [{ shelf: "a", no: 1 }, { shelf: "a", no: 2 }] });
      const to = await em.save(E.Box, { name: "to", items: [] });
      const buffer = em.buffer({ orphanRemoval: true });
      const read = (box: any) => buffer.findOne(E.Box, { where: { id: box.id }, relations: ["items"] });
      const [left, right] = [await read(from), await read(to)];
      left.items.splice(left.items.findIndex((item: any) => item.no === 1), 1);
      right.items.push(Object.assign(new E.BoxItem(), { shelf: "a", no: 1 }));
      expect(buffer.preview().filter((entry: any) => entry.action === "delete")).toEqual([]);
      await buffer.flush();
      const items = await em.find(E.BoxItem, { orderBy: { no: "ASC" }, relations: ["box"] });
      expect(items.map((item: any) => [item.no, item.box.name])).toEqual([[1, "to"], [2, "from"]]);
    });

    describe("follow a bulk operation", () => {
      let next = 9007199254740993n;
      const counter = async (values: object = {}): Promise<any> => {
        const id = String(next++);
        await em.save(E.Counter, { id, name: "Kim", price: "1.50", ...values });
        return id;
      };

      it("that names a key or a decimal in another form", async () => {
        const id = await counter();
        const buffer = em.buffer();
        const held = await buffer.findOne(E.Counter, { where: { id } });
        buffer.updateMany(E.Counter, { where: { id: BigInt(id) }, set: { hits: 1 } });
        await buffer.flush();
        expect(held).toMatchObject({ hits: 1, version: 2 });

        buffer.updateMany(E.Counter, { where: { id, price: 1.5 }, set: { hits: 2 } });
        await buffer.flush();
        const current = await buffer.findOne(E.Counter, { where: { id } });
        expect(current).toMatchObject({ hits: 2, version: 3 });

        buffer.deleteMany(E.Counter, { id: BigInt(id) });
        await buffer.flush();
        expect(await buffer.findOne(E.Counter, { where: { id } })).toBeNull();
      });

      it("that matches the stored value of a row with an unwritten change", async () => {
        const id = await counter();
        const buffer = em.buffer({ changeTracking: "DEFERRED_EXPLICIT" });
        const held = await buffer.findOne(E.Counter, { where: { id } });
        held.name = "Lee";
        buffer.updateMany(E.Counter, { where: { id, name: "Kim" }, set: { hits: 5 } });
        await buffer.flush();
        expect(held).toMatchObject({ name: "Lee", hits: 5, version: 2 });

        buffer.markDirty(held);
        await buffer.flush();
        expect(await em.findOne(E.Counter, { where: { id } })).toMatchObject({ name: "Lee", hits: 5, version: 3 });
      });

      it("whose text the database compares without case", async () => {
        const id = await counter();
        const buffer = em.buffer();
        await buffer.findOne(E.Counter, { where: { id } });
        buffer.updateMany(E.Counter, { where: { id, name: "KIM" }, set: { hits: 7 } });
        await buffer.flush();
        const current = await buffer.findOne(E.Counter, { where: { id } });
        const row = await em.findOne(E.Counter, { where: { id } });
        expect(current).toMatchObject({ hits: row.hits, version: row.version });
        current.name = "Park";
        await buffer.flush();
        expect((await em.findOne(E.Counter, { where: { id } })).name).toBe("Park");
      });
    });
  });
}
