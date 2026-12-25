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
  Version,
  bufferPlugin,
} from "../../../src";
import { WriteExecutor } from "../../../src/core/entity-manager/WriteExecutor";
import sql from "../../../src/utils/sqlTag";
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

const TABLES = ["tk_locker", "tk_hook", "tk_rack", "tk_beast", "tk_ticket", "tk_wide_item", "tk_wide", "tk_parcel", "tk_pass", "tk_seat", "tk_entry", "tk_day", "tk_club", "tk_part", "tk_kit", "tk_pet", "tk_card", "tk_badge", "tk_item", "tk_owner_tag", "tk_dog", "tk_animal", "tk_line", "tk_order", "tk_owner", "tk_tag", "tk_gen"];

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

  /** Its removal removes the owner, whose key it declares under the column's name. */
  @Entity({ name: "tk_pet" })
  class Pet {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", transformer: user }) ownerId!: any;
    @OneToOne(() => Owner, { cascade: ["delete"] })
    @RelationColumn({ name: "ownerId" })
    owner!: any;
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

  /** It declares one column of the key, under another name. */
  @Entity({ name: "tk_parcel" })
  class Parcel {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "order_no", transformer: prefixed("O-"), nullable: true }) orderNo!: any;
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

  /** Its key has no transformer, while the rows that refer to it declare one. */
  @Entity({ name: "tk_club" })
  class Club {
    @PrimaryColumn({ type: "int" }) id!: number;
    @OneToMany(() => Seat, { mappedBy: "club", cascade: ["insert", "delete"] }) seats!: any[];
    @OneToOne(() => Pass, { inverseSide: "club", cascade: ["insert", "delete"] }) pass!: any;
  }

  @Entity({ name: "tk_seat" })
  class Seat {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", name: "club_ref", transformer: prefixed("C-"), nullable: true }) clubRef!: any;
    @ManyToOne(() => Club, (club) => club.seats)
    @RelationColumn({ name: "club_ref" })
    club!: Club;
  }

  /** The key of the club is also its own. */
  @Entity({ name: "tk_pass" })
  class Pass {
    @PrimaryColumn({ type: "int", name: "club_ref", transformer: prefixed("C-") }) clubRef!: any;
    @OneToOne(() => Club, { inverseSide: "pass", fkProperty: "clubRef" })
    @RelationColumn({ name: "club_ref" })
    club!: Club;
  }

  /** Its `clubId` has nothing to do with the relation. */
  @Entity({ name: "tk_locker" })
  class Locker {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int" }) clubId!: number;
    @Column({ type: "int", name: "club_ref", nullable: true }) clubRef!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
    @ManyToOne(() => Club, (club) => club.id, { lazy: true })
    @RelationColumn({ name: "club_ref", nullable: true })
    lazyClub!: any;
  }

  /** The property that declares the join column has the column's name. */
  @Entity({ name: "tk_rack" })
  class Rack {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", nullable: true }) club_id!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club_id", nullable: true })
    club!: any;
  }

  /** The same, with a relation read on access. */
  @Entity({ name: "tk_hook" })
  class Hook {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", nullable: true }) club_id!: number | null;
    @ManyToOne(() => Club, (club) => club.id, { lazy: true })
    @RelationColumn({ name: "club_id", nullable: true })
    club!: any;
  }

  /** Only one of its subclasses declares the join column. */
  @Entity({ name: "tk_beast" })
  @Inheritance({ strategy: "SINGLE_TABLE" })
  class Beast {
    @PrimaryColumn({ type: "int" }) id!: number;
    @ManyToOne(() => Club, (club) => club.id, { lazy: true })
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }
  @Entity()
  @DiscriminatorValue("lion")
  class Lion extends Beast {
    @Column({ type: "int", name: "club_ref", nullable: true }) clubRef!: number | null;
  }
  @Entity()
  @DiscriminatorValue("bear")
  class Bear extends Beast {
    @Column({ type: "int", nullable: true }) weight!: number | null;
  }

  /** Its relations are read on access, outside a write buffer. */
  @Entity({ name: "tk_ticket" })
  class Ticket {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "club_ref", transformer: prefixed("C-"), nullable: true }) clubRef!: any;
    @ManyToOne(() => Club, (club) => club.id, { lazy: true })
    @RelationColumn({ name: "club_ref" })
    club!: any;
    @ManyToOne(() => Owner, (owner) => owner.id, { lazy: true })
    @RelationColumn({ name: "owner_id", nullable: true })
    owner!: any;
    @ManyToOne(() => Order, (order) => order.lines, { lazy: true })
    @RelationColumn([
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "no" },
    ])
    order!: any;
  }

  /** Its key has no transformer, but a driver may give it as text. */
  @Entity({ name: "tk_wide" })
  class Wide {
    @PrimaryColumn({ type: "bigint" }) id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @OneToMany(() => WideItem, { mappedBy: "wide", cascade: ["insert", "update", "delete"] }) items!: any[];
  }

  @Entity({ name: "tk_wide_item" })
  class WideItem {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Version() version!: number;
    @ManyToOne(() => Wide, (wide) => wide.items)
    @RelationColumn({ name: "wide_id" })
    wide!: Wide;
  }

  @Entity({ name: "tk_day" })
  class Day {
    @PrimaryColumn({ type: "date" }) day!: any;
    @ManyToOne(() => Club, (club) => club.id, { eager: true })
    @RelationColumn({ name: "club_id", nullable: true })
    club!: Club;
  }

  @Entity({ name: "tk_entry" })
  class Entry {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "date", name: "day_ref", nullable: true }) dayRef!: any;
    @ManyToOne(() => Day, (day) => day.day)
    @RelationColumn({ name: "day_ref" })
    day!: Day;
  }

  /** Its key is converted on reads alone. */
  @Entity({ name: "tk_kit" })
  class Kit {
    @PrimaryGeneratedColumn({ type: "int", transformer: { from: (value: any) => `K-${value}` } } as any) id!: any;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @OneToMany(() => Part, { mappedBy: "kit", cascade: ["insert"] }) parts!: any[];
  }

  @Entity({ name: "tk_part" })
  class Part {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Kit, (kit) => kit.parts)
    @RelationColumn({ name: "kit_id", nullable: true })
    kit!: Kit;
  }

  return { Owner, Tag, Item, Badge, Card, Pet, Order, Line, Parcel, Generated, Animal, Dog, Club, Seat, Pass, Day, Entry, Kit, Part, Locker, Rack, Hook, Beast, Lion, Bear, Ticket, Wide, WideItem };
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

    it("a declared join column with a transformer refers to a key without one", async () => {
      await em.save(e.Club, { id: 7, seats: [{}], pass: {} });
      await em.saveMany(e.Club, [{ id: 8, seats: [{}] }]);
      await em.save(e.Seat, { club: { id: 7 } });
      await em.save(e.Seat, { clubId: 7 });
      await em.save(e.Seat, { club: 7 });
      await em.save(e.Pass, { club: { id: 8 } });
      expect(await rows("SELECT club_ref FROM tk_seat ORDER BY club_ref")).toEqual([
        { club_ref: 7 }, { club_ref: 7 }, { club_ref: 7 }, { club_ref: 7 }, { club_ref: 8 },
      ]);
      expect(await rows("SELECT club_ref FROM tk_pass ORDER BY club_ref")).toEqual([{ club_ref: 7 }, { club_ref: 8 }]);
      expect((await em.delete(e.Club, { id: 7 })).affected).toBe(1);
      expect(await rows("SELECT club_ref FROM tk_seat")).toEqual([{ club_ref: 8 }]);
      expect(await rows("SELECT club_ref FROM tk_pass")).toEqual([{ club_ref: 8 }]);
    }, 60000);

    it("a declared join column takes an SQL fragment", async () => {
      await em.save(e.Club, { id: 7 });
      await em.save(e.Pass, { club: { id: sql`3 + 4` } });
      expect(await rows("SELECT club_ref FROM tk_pass")).toEqual([{ club_ref: 7 }]);
    }, 60000);

    it("upsert() converts a bare key as the declared join column does", async () => {
      await em.save(e.Club, { id: 7 });
      await em.upsert(e.Badge, { id: 9, owner: "U-1" }, ["id"]);
      await em.upsert(e.Seat, { id: 9, club: "C-7" }, ["id"]);
      await em.upsert(e.Seat, { id: 10, clubId: "C-7" }, ["id"]);
      await em.upsert(e.Seat, { id: 11, club: { id: 7 } }, ["id"]);
      await em.upsert(e.Seat, { id: 12, club: {}, clubId: "C-7" }, ["id"]);
      expect(await rows("SELECT owner_ref FROM tk_badge")).toEqual([{ owner_ref: 1 }]);
      expect(await rows("SELECT club_ref FROM tk_seat")).toEqual([
        { club_ref: 7 }, { club_ref: 7 }, { club_ref: 7 }, { club_ref: 7 },
      ]);

      await em.save(e.Order, { region: 3, no: "O-5" });
      await em.upsert(e.Parcel, { id: 1, order_region: 3, order_no: "O-5" }, ["id"]);
      await em.upsert(e.Parcel, { id: 2, order: { region: 3, no: "O-5" } }, ["id"]);
      expect(await rows("SELECT order_region, order_no FROM tk_parcel")).toEqual([
        { order_region: 3, order_no: 5 }, { order_region: 3, order_no: 5 },
      ]);
    }, 60000);

    it("a date key given as text is bound as it is", async () => {
      expect(await em.save(e.Day, { day: "2026-12-25" })).toMatchObject({ day: expect.any(Date) });
      await em.upsert(e.Entry, { id: 1, day: { day: "2026-12-25" } }, ["id"]);
      expect(await rows("SELECT id FROM tk_entry WHERE day_ref = '2026-12-25'")).toEqual([{ id: 1 }]);
    }, 60000);

    it("a generated key converted on reads alone reaches the children", async () => {
      const kit: any = { name: "a", parts: [{}] };
      const saved = await em.save(e.Kit, kit);
      const [{ id }] = await rows("SELECT id FROM tk_kit");
      expect([saved.id, kit.id]).toEqual([`K-${id}`, `K-${id}`]);
      expect(await rows("SELECT kit_id FROM tk_part")).toEqual([{ kit_id: id }]);
    }, 60000);

    it("a buffer updates a row", async () => {
      const buf = em.buffer();
      const ann = await buf.findOne(e.Owner, { where: { id: "U-1" } });
      ann.name = "new";
      await buf.flush();
      expect(await rows("SELECT id, name FROM tk_owner")).toEqual([{ id: 1, name: "new" }]);
    }, 60000);

    it("loads lazy relations", async () => {
      await em.save(e.Club, { id: 7 });
      await em.save(e.Order, { region: 3, no: "O-5" });
      await em.save(e.Ticket, { id: 1, club: { id: 7 }, owner: { id: "U-1" }, order: { region: 3, no: "O-5" } });
      const ticket = await em.findOne(e.Ticket, { where: { id: 1 } });
      expect(await ticket.club).toMatchObject({ id: 7 });
      expect(await ticket.owner).toMatchObject({ id: "U-1" });
      expect(await ticket.order).toMatchObject({ region: 3, no: "O-5" });
    }, 60000);

    it("loads lazy relations whose join column is declared under its own name", async () => {
      await em.save(e.Club, { id: 7 });
      await rows("INSERT INTO tk_rack (id, club_id) VALUES (1, 7)");
      await rows("INSERT INTO tk_hook (id, club_id) VALUES (1, 7)");
      expect(await (await em.findOne(e.Hook, { where: { id: 1 } })).club).toMatchObject({ id: 7 });
      expect(await (await em.buffer({ lazy: true }).findOne(e.Hook, { where: { id: 1 } })).club).toMatchObject({ id: 7 });
      expect(await (await em.buffer({ lazy: true }).findOne(e.Rack, { where: { id: 1 } })).club).toMatchObject({ id: 7 });
    }, 60000);

    it("loads lazy relations of a hierarchy where one subclass declares the join column", async () => {
      await em.save(e.Club, { id: 7 });
      await em.save(e.Lion, { id: 1, club: { id: 7 } });
      await em.save(e.Bear, { id: 2, club: { id: 7 } });
      await em.save(e.Beast, { id: 3, club: { id: 7 } });
      const [lion, bear, beast] = await em.find(e.Beast, { orderBy: { id: "ASC" } });
      expect(lion).toBeInstanceOf(e.Lion);
      expect(await lion.club).toMatchObject({ id: 7 });
      expect(await bear.club).toMatchObject({ id: 7 });
      expect(await beast.club).toMatchObject({ id: 7 });
      expect(await (await em.findOne(e.Lion, { where: { id: 1 } })).club).toMatchObject({ id: 7 });
    }, 60000);

    describe("a write buffer", () => {
      const make = (Entity: any, values: any = {}) => Object.assign(new Entity(), values);
      const open = () => em.buffer({ cascade: { persist: true, remove: true }, manyToManySync: true });

      it("inserts rows and their relations", async () => {
        const buf = open();
        const bob = make(e.Owner, {
          id: "U-2", name: "bob", items: [make(e.Item, { name: "a" })], badge: make(e.Badge), tags: [make(e.Tag, { id: "T-7" })],
        });
        buf.persist(bob);
        buf.persist(make(e.Item, { name: "b", owner: bob }));
        buf.persist(make(e.Order, { region: 3, no: "O-5", lines: [make(e.Line)] }));
        buf.persist(make(e.Club, { id: 7, seats: [make(e.Seat)], pass: make(e.Pass) }));
        const entries = await buf.preview();
        expect(entries.find((entry: any) => entry.entity === "Badge")?.data).toMatchObject({ ownerId: "U-2" });
        expect(entries.find((entry: any) => entry.entity === "tk_owner_tag")?.data).toEqual({ owner_id: 2, tag_id: 7 });
        await buf.flush();
        expect(await rows("SELECT name, owner_id FROM tk_item ORDER BY name")).toEqual([
          { name: "a", owner_id: 2 }, { name: "b", owner_id: 2 },
        ]);
        expect(await rows("SELECT owner_ref FROM tk_badge")).toEqual([{ owner_ref: 2 }]);
        expect(await rows("SELECT owner_id, tag_id FROM tk_owner_tag")).toEqual([{ owner_id: 2, tag_id: 7 }]);
        expect(await rows("SELECT order_region, order_no FROM tk_line")).toEqual([{ order_region: 3, order_no: 5 }]);
        expect(await rows("SELECT club_ref FROM tk_seat")).toEqual([{ club_ref: 7 }]);
        expect(await rows("SELECT club_ref FROM tk_pass")).toEqual([{ club_ref: 7 }]);
      }, 60000);

      it("changes and clears relations", async () => {
        await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }], tags: [{ id: "T-7" }] });
        const buf = open();
        const ann = await buf.findOne(e.Owner, { where: { id: "U-1" }, relations: ["items"] });
        ann.items.push(make(e.Item, { name: "b" }));
        const bob = await buf.findOne(e.Owner, { where: { id: "U-2" }, relations: ["tags"] });
        bob.tags = [make(e.Tag, { id: "T-8" })];
        const item = await buf.findOne(e.Item, { where: { name: "a" }, relations: ["owner"] });
        item.owner = ann;
        await buf.flush();
        expect(await rows("SELECT name, owner_id FROM tk_item ORDER BY name")).toEqual([
          { name: "a", owner_id: 1 }, { name: "b", owner_id: 1 },
        ]);
        expect(await rows("SELECT owner_id, tag_id FROM tk_owner_tag")).toEqual([{ owner_id: 2, tag_id: 8 }]);
        item.owner = 2;
        await buf.flush();
        expect(await rows("SELECT owner_id FROM tk_item WHERE name = 'a'")).toEqual([{ owner_id: 2 }]);
      }, 60000);

      it("a clean row is not written again", async () => {
        await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }], badge: {} });
        const buf = open();
        await buf.findOne(e.Owner, { where: { id: "U-2" }, relations: ["items", "badge"] });
        await buf.find(e.Item, { relations: ["owner"] });
        expect(await buf.flush()).toMatchObject({ inserts: 0, updates: 0, deletes: 0 });

        await em.save(e.Wide, { id: 7, name: "w", items: [{ id: 1 }, { id: 2 }] });
        const wides = open();
        await wides.find(e.WideItem, { relations: ["wide"] });
        expect(await wides.flush()).toMatchObject({ updates: 0 });
        const wide = await wides.findOne(e.Wide, { where: { id: 7 }, relations: ["items"] });
        wide.name = "new";
        expect(await wides.flush()).toMatchObject({ updates: 1 });
        expect(await rows("SELECT version FROM tk_wide_item")).toEqual([{ version: 1 }, { version: 1 }]);
        wides.remove(wide);
        await wides.flush();
        expect(await wides.findOne(e.WideItem, { where: { id: 1 } })).toBeNull();
      }, 60000);

      it("loads relations on access", async () => {
        await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }], badge: {}, tags: [{ id: "T-7" }] });
        await em.save(e.Order, { region: 3, no: "O-5", lines: [{}] });
        await em.save(e.Club, { id: 7, seats: [{}], pass: {} });
        await em.save(e.Locker, { id: 1, clubId: 99, club: { id: 7 } });
        const buf = em.buffer({ lazy: true });
        const bob = await buf.findOne(e.Owner, { where: { id: "U-2" } });
        expect(await bob.items).toMatchObject([{ name: "a" }]);
        expect(await bob.badge).toMatchObject({ ownerId: "U-2" });
        expect(await bob.tags).toMatchObject([{ id: "T-7" }]);
        const fresh = em.buffer({ lazy: true });
        expect(await (await fresh.findOne(e.Item, { where: { name: "a" } })).owner).toMatchObject({ id: "U-2" });
        const [badge] = await fresh.find(e.Badge);
        expect(await badge.owner).toMatchObject({ id: "U-2" });
        const [line] = await fresh.find(e.Line);
        expect(await line.order).toMatchObject({ region: 3, no: "O-5" });
        const order = await fresh.findOne(e.Order, { where: { region: 3 } });
        expect(await order.lines).toHaveLength(1);
        const [pass] = await fresh.find(e.Pass);
        expect(await pass.club).toMatchObject({ id: 7 });
        const club = await em.buffer({ lazy: true }).findOne(e.Club, { where: { id: 7 } });
        expect(await club.seats).toMatchObject([{ clubRef: "C-7" }]);
        expect(await club.pass).toMatchObject({ clubRef: "C-7" });
        const [seat] = await em.buffer({ lazy: true }).find(e.Seat);
        expect(await seat.club).toMatchObject({ id: 7 });
        const [locker] = await em.buffer({ lazy: true }).find(e.Locker);
        expect(await locker.club).toMatchObject({ id: 7 });
        expect(await locker.lazyClub).toMatchObject({ id: 7 });
        await em.save(e.Club, { id: 99 });
        await em.query("UPDATE tk_locker SET club_ref = NULL");
        const [empty] = await em.buffer({ lazy: true }).find(e.Locker);
        expect(await empty.club).toBeUndefined();
        expect(await empty.lazyClub).toBeUndefined();
      }, 60000);

      it("removes a row with its children", async () => {
        await em.save(e.Owner, { id: "U-2", name: "bob", items: [{ name: "a" }] });
        await em.save(e.Item, { name: "kept", owner: { id: "U-1" } });
        await em.save(e.Order, { region: 3, no: "O-5", lines: [{}] });
        const buf = open();
        buf.remove(await buf.findOne(e.Owner, { where: { id: "U-2" }, relations: ["items"] }));
        buf.delete(e.Order, { region: 3, no: ["O-5"] });
        await buf.flush();
        expect(await rows("SELECT name FROM tk_item")).toEqual([{ name: "kept" }]);
        expect(await rows("SELECT id FROM tk_line")).toEqual([]);
        await em.save(e.Item, { name: "b", owner: { id: "U-1" } });
        const other = open();
        other.delete(e.Owner, { id: { in: ["U-1"] } });
        await other.flush();
        expect(await rows("SELECT id FROM tk_item")).toEqual([]);
        expect(await rows("SELECT id FROM tk_owner")).toEqual([]);

        await em.saveMany(e.Owner, [{ id: "U-2", name: "b" }, { id: "U-3", name: "c" }]);
        await em.save(e.Pet, { id: 1, owner: { id: "U-2" } });
        const last = open();
        last.delete(e.Pet, { ownerId: { in: ["U-2"] } });
        await last.flush();
        expect(await rows("SELECT id FROM tk_owner")).toEqual([{ id: 3 }]);
      }, 60000);
    });
  });
}
