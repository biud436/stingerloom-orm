/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Writes of rows whose primary key has a `transformer`.
 *
 * An entity holds "U-1" where the database holds 1. save() looked the row up
 * by "U-1", and a relation wrote "U-1" to the foreign key column, so an
 * update failed as a duplicate and a related row could not be stored.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { WriteExecutor } from "../../../src/core/entity-manager/WriteExecutor";
import { createTestConnection } from "./test-connection";

/** Refuses a value of the other side, so a value converted twice or never fails. */
const prefixed = (prefix: string) => ({
  to: (value: any) => {
    if (typeof value !== "string" || !value.startsWith(prefix)) throw new Error(`to(${JSON.stringify(value)})`);
    return Number(value.slice(prefix.length));
  },
  from: (value: any) => {
    if (!/^\d+$/.test(String(value))) throw new Error(`from(${JSON.stringify(value)})`);
    return `${prefix}${value}`;
  },
});

const TABLES = ["tk_card", "tk_badge", "tk_item", "tk_owner_tag", "tk_dog", "tk_animal", "tk_line", "tk_order", "tk_owner", "tk_tag", "tk_gen"];

function define() {
  const user = prefixed("U-");

  @Entity({ name: "tk_owner" })
  class Owner {
    @PrimaryColumn({ type: "int", transformer: user }) id!: any;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @OneToMany(() => Item, { mappedBy: "owner", cascade: ["insert", "update", "delete"] }) items!: Item[];
    @OneToOne(() => Badge, { inverseSide: "owner", cascade: ["insert", "update", "delete"] }) badge!: any;
    @ManyToMany(() => Tag, {
      cascade: ["insert"],
      joinTable: { name: "tk_owner_tag", joinColumn: "owner_id", inverseJoinColumn: "tag_id" },
    })
    tags!: Tag[];
  }

  @Entity({ name: "tk_tag" })
  class Tag {
    @PrimaryColumn({ type: "int", transformer: prefixed("T-") }) id!: any;
  }

  /** Its foreign key column has no transformer. */
  @Entity({ name: "tk_item" })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @ManyToOne(() => Owner, (owner) => owner.items, { cascade: ["insert"] })
    @RelationColumn({ name: "owner_id", nullable: true })
    owner!: Owner;
  }

  /** It declares its foreign key column, with the transformer of the key. */
  @Entity({ name: "tk_badge" })
  class Badge {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", name: "owner_ref", transformer: user, nullable: true }) ownerId!: any;
    @OneToOne(() => Owner, { inverseSide: "badge" })
    @RelationColumn({ name: "owner_ref" })
    owner!: Owner;
  }

  /** It owns the relation, and its removal removes the owner. */
  @Entity({ name: "tk_card" })
  class Card {
    @PrimaryGeneratedColumn() id!: number;
    @OneToOne(() => Owner, { cascade: ["insert", "delete"] })
    @RelationColumn({ name: "owner_id" })
    owner!: Owner;
  }

  @Entity({ name: "tk_order" })
  class Order {
    @PrimaryColumn({ type: "int" }) region!: number;
    @PrimaryColumn({ type: "int", transformer: prefixed("O-") }) no!: any;
    @OneToMany(() => Line, { mappedBy: "order", cascade: ["insert", "delete"] }) lines!: Line[];
  }

  @Entity({ name: "tk_line" })
  class Line {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Order, (order) => order.lines)
    @RelationColumn([
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "no" },
    ])
    order!: Order;
  }

  @Entity({ name: "tk_gen" })
  class Generated {
    @PrimaryGeneratedColumn({ type: "int", transformer: prefixed("G-") } as any) id!: any;
    @Column({ type: "varchar", length: 20 }) name!: string;
  }

  @Entity({ name: "tk_animal" })
  @Inheritance({ strategy: "JOINED" })
  class Animal {
    @PrimaryColumn({ type: "int", transformer: prefixed("A-") }) id!: any;
    @Column({ type: "varchar", length: 20 }) name!: string;
  }
  @Entity({ name: "tk_dog" })
  @DiscriminatorValue("dog")
  class Dog extends Animal {
    @Column({ type: "int" }) bark!: number;
  }

  return { Owner, Tag, Item, Badge, Card, Order, Line, Generated, Animal, Dog };
}

export function defineTransformedKeySuite(label: string, type: string, options: () => Record<string, any>): void {
  // PostgreSQL always has RETURNING.
  const servers = type === "postgres" ? ["with RETURNING"] : ["with RETURNING", "without RETURNING"];

  describe.each(servers)(`[Integration][${label}] writes of a key with a transformer, %s`, (server) => {
    let conn: any;
    let em: any;
    let e: ReturnType<typeof define>;
    const rows = (sql: string) => em.query(sql);

    beforeAll(async () => {
      conn = await createTestConnection({ ...options(), synchronize: true, logging: false }, () => {
        e = define();
        return { entities: Object.values(e) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);
    afterAll(async () => {
      for (const table of TABLES) await em?.query(`DROP TABLE IF EXISTS ${table}`);
      await conn?.cleanup();
    }, 60000);
    beforeEach(async () => {
      if (server === "without RETURNING") {
        jest.spyOn(WriteExecutor.prototype as any, "supportsInsertReturning").mockReturnValue(false);
      }
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
      await em.save(e.Owner, { id: "U-1", name: "ann" });
    }, 60000);
    afterEach(() => jest.restoreAllMocks());

    it("save() inserts a row, then updates it", async () => {
      expect(await em.save(e.Owner, { id: "U-2", name: "bob" })).toMatchObject({ id: "U-2", name: "bob" });
      expect(await em.save(e.Owner, { id: "U-2", name: "new" })).toMatchObject({ id: "U-2", name: "new" });
      expect(await rows("SELECT id, name FROM tk_owner ORDER BY id")).toEqual([{ id: 1, name: "ann" }, { id: 2, name: "new" }]);
    }, 60000);

    it("save() gives a generated key", async () => {
      const item: any = { name: "a" };
      const saved = await em.save(e.Generated, item);
      expect(saved).toMatchObject({ id: expect.stringMatching(/^G-\d+$/), name: "a" });
      expect(item.id).toBe(saved.id);
      expect(await em.save(e.Generated, { id: saved.id, name: "b" })).toEqual({ id: saved.id, name: "b" });
      const [second] = await em.saveMany(e.Generated, [{ name: "c" }]);
      expect(second).toMatchObject({ id: expect.stringMatching(/^G-\d+$/), name: "c" });
    }, 60000);

    it("saveMany() inserts rows, then updates them", async () => {
      const read: any[] = [];
      em.addSubscriber({
        listenTo: () => e.Owner,
        beforeUpdate: (event: any) => { read.push(event.databaseEntity?.name); },
      });
      await em.saveMany(e.Owner, [{ id: "U-2", name: "b" }, { id: "U-3", name: "c" }]);
      const saved = await em.saveMany(e.Owner, [{ id: "U-3", name: "c2" }, { id: "U-2", name: "b2" }]);
      expect(saved).toMatchObject([{ id: "U-3", name: "c2" }, { id: "U-2", name: "b2" }]);
      expect(read).toEqual(["c", "b"]);
      expect(await rows("SELECT id, name FROM tk_owner ORDER BY id")).toEqual([
        { id: 1, name: "ann" }, { id: 2, name: "b2" }, { id: 3, name: "c2" },
      ]);
    }, 60000);

    it("save() stores and updates a JOINED child", async () => {
      expect(await em.save(e.Dog, { id: "A-1", name: "rex", bark: 1 })).toMatchObject({ id: "A-1", name: "rex", bark: 1 });
      expect(await em.save(e.Dog, { id: "A-1", name: "max", bark: 2 })).toMatchObject({ id: "A-1", name: "max", bark: 2 });
      expect(await rows("SELECT id, bark FROM tk_dog")).toEqual([{ id: 1, bark: 2 }]);
    }, 60000);

    it("a row takes the key of a related object", async () => {
      const owner = { id: "U-1" };
      await em.save(e.Item, { name: "a", owner });
      await em.insertMany(e.Item, [{ name: "b", owner }]);
      await em.saveMany(e.Owner, [2, 3, 4].map((n) => ({ id: `U-${n}`, name: `n${n}` })));
      const badge = await em.save(e.Badge, { owner });
      await em.insertMany(e.Badge, [{ owner: { id: "U-2" } }]);
      await em.save(e.Badge, { ownerId: "U-3" });
      expect(await rows("SELECT name, owner_id FROM tk_item ORDER BY name")).toEqual([
        { name: "a", owner_id: 1 }, { name: "b", owner_id: 1 },
      ]);
      expect(badge.ownerId).toBe("U-1");
      expect(await rows("SELECT owner_ref FROM tk_badge ORDER BY owner_ref")).toEqual([
        { owner_ref: 1 }, { owner_ref: 2 }, { owner_ref: 3 },
      ]);

      const [item] = await em.find(e.Item, { where: { name: "a" }, relations: ["owner"] });
      expect(item).toMatchObject({ ownerId: 1, owner: { id: "U-1" } });
      item.owner = { id: "U-2" };
      await em.save(e.Item, item);
      await em.save(e.Badge, { id: badge.id, owner: { id: "U-4" } });
      expect(await rows("SELECT owner_id FROM tk_item WHERE name = 'a'")).toEqual([{ owner_id: 2 }]);
      expect(await rows(`SELECT owner_ref FROM tk_badge WHERE id = ${badge.id}`)).toEqual([{ owner_ref: 4 }]);
    }, 60000);

    it("save() cascades to children, links and counterparts", async () => {
      await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }], badge: {}, tags: [{ id: "T-7" }] });
      await em.save(e.Owner, { id: "U-1", name: "ann", items: [{ name: "b" }] });
      await em.saveMany(e.Owner, [{ id: "U-3", name: "cat", items: [{ name: "c" }] }]);
      expect(await rows("SELECT name, owner_id FROM tk_item ORDER BY name")).toEqual([
        { name: "a", owner_id: 2 }, { name: "b", owner_id: 1 }, { name: "c", owner_id: 3 },
      ]);
      expect(await rows("SELECT owner_ref FROM tk_badge")).toEqual([{ owner_ref: 2 }]);
      expect(await rows("SELECT owner_id, tag_id FROM tk_owner_tag")).toEqual([{ owner_id: 2, tag_id: 7 }]);
    }, 60000);

    it("save() cascades to a new parent", async () => {
      await em.save(e.Item, { name: "a", owner: { id: "U-2", name: "bob" } });
      await em.save(e.Card, { owner: { id: "U-3", name: "cat" } });
      expect(await rows("SELECT owner_id FROM tk_item")).toEqual([{ owner_id: 2 }]);
      expect(await rows("SELECT owner_id FROM tk_card")).toEqual([{ owner_id: 3 }]);
    }, 60000);

    it("save() and delete() cascade over a composite key", async () => {
      await em.save(e.Order, { region: 3, no: "O-5", lines: [{}] });
      await em.save(e.Line, { order: { region: 3, no: "O-5" } });
      expect(await rows("SELECT order_region, order_no FROM tk_line")).toEqual([
        { order_region: 3, order_no: 5 }, { order_region: 3, order_no: 5 },
      ]);
      expect((await em.delete(e.Order, { region: 3, no: "O-5" })).affected).toBe(1);
      expect(await rows("SELECT id FROM tk_line")).toEqual([]);
    }, 60000);

    it("delete() cascades to children, counterparts and owned rows", async () => {
      await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }], badge: {} });
      await em.save(e.Item, { name: "kept", owner: { id: "U-1" } });
      expect((await em.delete(e.Owner, { id: "U-2" })).affected).toBe(1);
      expect(await rows("SELECT name FROM tk_item")).toEqual([{ name: "kept" }]);
      expect(await rows("SELECT id FROM tk_badge")).toEqual([]);

      const card = await em.save(e.Card, { owner: { id: "U-3", name: "cat" } });
      await em.delete(e.Card, { id: card.id });
      expect(await rows("SELECT id FROM tk_owner")).toEqual([{ id: 1 }]);
    }, 60000);

    it("upsert() takes the key of a related object", async () => {
      await em.upsert(e.Item, { id: 9, name: "a", owner: { id: "U-1" } }, ["id"]);
      await em.upsert(e.Badge, { id: 9, owner: { id: "U-1" } }, ["id"]);
      expect(await rows("SELECT owner_id FROM tk_item")).toEqual([{ owner_id: 1 }]);
      expect(await rows("SELECT owner_ref FROM tk_badge")).toEqual([{ owner_ref: 1 }]);
    }, 60000);

    it("a buffer updates a row", async () => {
      const buf = em.buffer();
      const ann = await buf.findOne(e.Owner, { where: { id: "U-1" } });
      ann.name = "new";
      await buf.flush();
      expect(await rows("SELECT id, name FROM tk_owner")).toEqual([{ id: 1, name: "new" }]);
    }, 60000);
  });
}
