/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Which property holds the foreign key of a relation.
 *
 * `clubId` is the property a row states the key of the relation `club` under.
 * When the entity has an unrelated `@Column` of that name, it is a column
 * like any other: save() wrote its value to the foreign key, and a cascade or
 * a read put the key over it. A `@Column` that declares the join column under
 * the column's own name holds the key: reads left it empty.
 */
import "reflect-metadata";
import {
  Column,
  ComputedColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const TABLES = [
  "rk_locker", "rk_crate", "rk_shelf", "rk_link", "rk_lodge", "rk_badge", "rk_tag", "rk_leg", "rk_seat", "rk_cell", "rk_van", "rk_car", "rk_beast", "rk_swap", "rk_trade", "rk_deal", "rk_note", "rk_slot", "rk_once", "rk_pup", "rk_kit", "rk_cub", "rk_pet", "rk_club",
];

/** `locker` is the entity under test, `key` the property that holds its foreign key. */
const SHAPES = [
  { shape: "declared under another name", entity: "Locker", table: "rk_locker", key: "clubRef" },
  { shape: "declared under the column's name", entity: "Badge", table: "rk_badge", key: "club_ref" },
  { shape: "named by fkProperty", entity: "Tag", table: "rk_tag", key: "clubKey" },
  { shape: "not declared", entity: "Crate", table: "rk_crate", key: "club_ref" },
] as const;

function define() {
  @Entity({ name: "rk_club" })
  class Club {
    @PrimaryColumn({ type: "int" }) id!: number;
    @OneToMany(() => Locker, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) lockers!: any[];
    @OneToMany(() => Badge, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) badges!: any[];
    @OneToMany(() => Crate, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) crates!: any[];
    @OneToMany(() => Tag, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) tags!: any[];
    @OneToMany(() => Swap, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) swaps!: any[];
    @OneToMany(() => Trade, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) trades!: any[];
    @OneToMany(() => Deal, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) deals!: any[];
    @OneToOne(() => Deal, { inverseSide: "host", cascade: ["insert", "update"] }) deal!: any;
    @OneToOne(() => Swap, { inverseSide: "host", cascade: ["insert", "update"] }) swap!: any;
    @OneToOne(() => Trade, { inverseSide: "host", cascade: ["insert", "update"] }) trade!: any;
    @OneToMany(() => Note, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) notes!: any[];
    @OneToMany(() => Shelf, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) shelves!: any[];
    @OneToMany(() => Shelf, { mappedBy: "guest", cascade: ["insert", "update"] }) guests!: any[];
    @OneToMany(() => Slot, { mappedBy: "club", cascade: ["insert", "update"] }) slots!: any[];
    @OneToMany(() => Once, { mappedBy: "club", cascade: ["insert", "update"] }) onces!: any[];
    @OneToMany(() => Pet, { mappedBy: "club", cascade: ["insert", "update"] }) pets!: any[];
  }

  @Entity({ name: "rk_locker" })
  class Locker {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @Column({ type: "int", name: "club_ref", nullable: true }) clubRef!: number | null;
    @ManyToOne(() => Club, (club) => club.lockers)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
    @Column({ type: "int", name: "old_host", nullable: true }) hostId!: number | null;
    @Column({ type: "int", name: "host_ref", nullable: true }) hostRef!: number | null;
    @OneToOne(() => Club)
    @RelationColumn({ name: "host_ref", nullable: true })
    host!: any;
  }

  @Entity({ name: "rk_badge" })
  class Badge {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @Column({ type: "int", name: "club_ref", nullable: true }) club_ref!: number | null;
    @ManyToOne(() => Club, (club) => club.badges)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }

  @Entity({ name: "rk_tag" })
  class Tag {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @ManyToOne(() => Club, (club) => club.tags, { fkProperty: "clubKey" })
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
    clubKey!: number | null;
  }

  @Entity({ name: "rk_crate" })
  class Crate {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @ManyToOne(() => Club, (club) => club.crates)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }

  /** The join column is the name of the relation, and `clubId` is taken. */
  @Entity({ name: "rk_lodge" })
  class Lodge {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club", nullable: true })
    club!: any;
  }

  /** The properties are the names of their columns. */
  @Entity({ name: "rk_shelf" })
  class Shelf {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", nullable: true }) club_id!: number | null;
    @Column({ type: "varchar", length: 20, nullable: true }) full_name!: string | null;
    @ComputedColumn({ expression: "id + 1", type: "int" }) next_id!: number;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club_id", nullable: true })
    club!: any;
    @ManyToOne(() => Club, (club) => club.id, { fkProperty: "guestKey" })
    @RelationColumn({ name: "club_id", nullable: true })
    guest!: any;
    @ManyToOne(() => Club, (club) => club.id, { joinColumn: "host_id" })
    host!: any;
  }
  @Entity({ name: "rk_link" })
  class Link {
    @PrimaryColumn({ type: "int" }) ancestor!: number;
    @PrimaryColumn({ type: "int" }) descendant!: number;
    @Column({ type: "int", nullable: true }) depth!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "ancestor", nullable: false })
    up!: any;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "descendant", nullable: false })
    down!: any;
  }

  /** The key is under `clubRef`, and there is no `clubId`. */
  @Entity({ name: "rk_seat" })
  class Seat {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "club_ref", nullable: true }) clubRef!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
    @OneToMany(() => Leg, { mappedBy: "seat" }) legs!: any[];
  }

  @Entity({ name: "rk_leg" })
  class Leg {
    @PrimaryColumn({ type: "int" }) id!: number;
    @ManyToOne(() => Seat, (seat) => seat.legs)
    @RelationColumn({ name: "seat_id", nullable: true })
    seat!: any;
  }

  @Entity({ name: "rk_cell" })
  class Cell {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "host_ref", nullable: true }) hostRef!: number | null;
    @OneToOne(() => Club, { cascade: ["delete"] })
    @RelationColumn({ name: "host_ref", nullable: true })
    host!: any;
  }

  /** A JOINED subclass has the unrelated `clubId`. */
  @Entity({ name: "rk_car" })
  @Inheritance({ strategy: "JOINED" })
  class Car {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "club_ref", nullable: true }) clubRef!: number | null;
    @ManyToOne(() => Club, (club) => club.id)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }
  @Entity({ name: "rk_van" })
  @DiscriminatorValue("van")
  class Van extends Car {
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
  }

  /** Only one SINGLE_TABLE subclass declares the join column. */
  @Entity({ name: "rk_beast" })
  @Inheritance({ strategy: "SINGLE_TABLE" })
  class Beast {
    @PrimaryColumn({ type: "int" }) id!: number;
    @ManyToOne(() => Club, (club) => club.id)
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

  /** The join columns are `spare` and `extra`, the names of other columns' properties. */
  @Entity({ name: "rk_swap" })
  class Swap {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "spare", nullable: true }) clubRef!: number | null;
    @Column({ type: "int", name: "old_spare", nullable: true }) spare!: number | null;
    @ManyToOne(() => Club, (club) => club.swaps, { cascade: ["insert"] })
    @RelationColumn({ name: "spare", nullable: true })
    club!: any;
    @Column({ type: "int", name: "extra", nullable: true }) hostRef!: number | null;
    @Column({ type: "int", name: "old_extra", nullable: true }) extra!: number | null;
    @OneToOne(() => Club, { cascade: ["delete"] })
    @RelationColumn({ name: "extra", nullable: true })
    host!: any;
  }

  /** The same without a `@Column` for the join columns. */
  @Entity({ name: "rk_trade" })
  class Trade {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_spare", nullable: true }) spare!: number | null;
    @ManyToOne(() => Club, (club) => club.trades, { cascade: ["insert"] })
    @RelationColumn({ name: "spare", nullable: true })
    club!: any;
    @Column({ type: "int", name: "old_extra", nullable: true }) extra!: number | null;
    @OneToOne(() => Club, { cascade: ["delete"] })
    @RelationColumn({ name: "extra", nullable: true })
    host!: any;
  }

  /** The same with the join columns given as an option. */
  @Entity({ name: "rk_deal" })
  class Deal {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_spare", nullable: true }) spare!: number | null;
    @ManyToOne(() => Club, (club) => club.deals, { cascade: ["insert"], joinColumn: "spare" })
    club!: any;
    @Column({ type: "int", name: "old_extra", nullable: true }) extra!: number | null;
    @OneToOne(() => Club, { cascade: ["delete"], joinColumn: "extra" })
    host!: any;
  }

  /** The relation property itself declares the join column. */
  @Entity({ name: "rk_note" })
  class Note {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "old_club", nullable: true }) clubId!: number | null;
    @Column({ type: "int", name: "club_ref", nullable: true })
    @ManyToOne(() => Club, (club) => club.notes)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }

  /** The join column is in the primary key. */
  @Entity({ name: "rk_slot" })
  class Slot {
    @PrimaryColumn({ type: "int", name: "club_ref" }) clubRef!: number;
    @PrimaryColumn({ type: "int" }) slot!: number;
    @ManyToOne(() => Club, (club) => club.slots, { cascade: ["insert", "update"] })
    @RelationColumn({ name: "club_ref", nullable: false })
    club!: any;
  }

  /** The join column is converted on writes alone. */
  @Entity({ name: "rk_once" })
  class Once {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int", name: "club_ref", nullable: true, transformer: { to: (value: any) => value && value + 1000 } as any })
    clubRef!: number | null;
    @ManyToOne(() => Club, (club) => club.onces, { createForeignKeyConstraints: false })
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }

  /** The root's table holds the join column; each subclass declares a property for it. */
  @Entity({ name: "rk_pet" })
  @Inheritance({ strategy: "JOINED" })
  class Pet {
    @PrimaryColumn({ type: "int" }) id!: number;
    @ManyToOne(() => Club, (club) => club.pets, { createForeignKeyConstraints: false })
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }
  @Entity({ name: "rk_pup" })
  @DiscriminatorValue("pup")
  class Pup extends Pet {
    @Column({ type: "int", nullable: true }) club_ref!: number | null;
  }
  @Entity({ name: "rk_kit" })
  @DiscriminatorValue("kit")
  class Kit extends Pet {
    @Column({ type: "int", name: "club_ref", nullable: true }) clubKey!: number | null;
  }
  @Entity({ name: "rk_cub" })
  @DiscriminatorValue("cub")
  class Cub extends Pet {
    @Column({ type: "int", name: "club_ref", nullable: true }) clubId!: number | null;
  }

  return { Pet, Pup, Kit, Cub, Slot, Once, Club, Locker, Badge, Tag, Crate, Shelf, Link, Lodge, Seat, Leg, Cell, Car, Van, Beast, Lion, Bear, Swap, Trade, Deal, Note };
}

export function defineRelationKeyNameSuite(label: string, options: () => Record<string, any>): void {
  describe(`[Integration][${label}] a column named like the key of a relation`, () => {
    let conn: any;
    let em: any;
    let e: ReturnType<typeof define>;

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
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
      await em.insertMany(e.Club, [{ id: 7 }, { id: 8 }, { id: 99 }]);
    }, 60000);

    describe.each(SHAPES)("join column $shape", ({ entity, table, key }) => {
      const collection = `${entity.toLowerCase()}s`;
      const rows = () => em.query(`SELECT id, old_club, club_ref FROM ${table} ORDER BY id`);
      const row = (id: number, old_club: number | null, club_ref: number | null) => ({ id, old_club, club_ref });

      it("writes state the two values apart", async () => {
        const Item = e[entity];
        await em.save(Item, { id: 1, clubId: 99, [key]: 7 });
        await em.save(Item, { id: 2, clubId: 99, club: { id: 7 } });
        await em.save(Item, { id: 3, clubId: 99 });
        await em.saveMany(Item, [{ id: 4, clubId: 99, [key]: 7 }]);
        await em.insertMany(Item, [{ id: 5, clubId: 99, [key]: 7 }]);
        await em.upsert(Item, { id: 6, clubId: 99, [key]: 7 }, ["id"]);
        expect(await rows()).toEqual([
          row(1, 99, 7), row(2, 99, 7), row(3, 99, null), row(4, 99, 7), row(5, 99, 7), row(6, 99, 7),
        ]);

        await em.save(Item, { id: 1, clubId: 8 });
        await em.save(Item, { id: 2, [key]: 8 });
        await em.save(Item, { id: 4, clubId: null });
        await em.updateMany(Item, { clubId: 8 }, { where: { id: 5 } });
        await em.save(Item, { id: 6, club: null });
        expect(await rows()).toEqual([
          row(1, 8, 7), row(2, 99, 8), row(3, 99, null), row(4, null, 7), row(5, 8, 7), row(6, 99, null),
        ]);
      }, 60000);

      it("a row read is saved as it was", async () => {
        const Item = e[entity];
        await em.query(`INSERT INTO ${table} (id, old_club, club_ref) VALUES (1, 99, 7)`);
        const item = await em.findOne(Item, { where: { id: 1 } });
        expect(item).toMatchObject({ clubId: 99, [key]: 7 });
        await em.save(Item, item);
        expect(await rows()).toEqual([row(1, 99, 7)]);

        const loaded = await em.findOne(Item, { where: { clubId: 99 }, relations: ["club"] });
        expect(loaded).toMatchObject({ clubId: 99, club: { id: 7 } });
        await em.save(Item, loaded);
        expect(await rows()).toEqual([row(1, 99, 7)]);
        expect(await em.find(Item, { where: { [key]: 7 } })).toHaveLength(1);
      }, 60000);

      it("cascades leave the unrelated column alone", async () => {
        await em.save(e.Club, { id: 7, [collection]: [{ id: 1, clubId: 99 }, { id: 2 }] });
        expect(await rows()).toEqual([row(1, 99, 7), row(2, null, 7)]);
        const club = await em.findOne(e.Club, { where: { id: 7 }, relations: [collection] });
        expect(club[collection]).toHaveLength(2);
        await em.delete(e.Club, { id: 99 });
        expect(await rows()).toEqual([row(1, 99, 7), row(2, null, 7)]);
        await em.delete(e.Club, { id: 7 });
        expect(await rows()).toEqual([]);
      }, 60000);

      it("a write buffer leaves the unrelated column alone", async () => {
        const buf = em.buffer();
        const club = await buf.findOne(e.Club, { where: { id: 7 }, relations: [collection] });
        club[collection].push(Object.assign(new e[entity](), { id: 1, clubId: 99 }));
        await buf.flush();
        expect(await rows()).toEqual([row(1, 99, 7)]);

        const other = em.buffer();
        const item = await other.findOne(e[entity], { where: { id: 1 } });
        item.clubId = 8;
        await other.flush();
        expect(await rows()).toEqual([row(1, 8, 7)]);
        item.club = await other.findOne(e.Club, { where: { id: 99 } });
        await other.flush();
        expect(await rows()).toEqual([row(1, 8, 99)]);

        const lazy = await em.buffer({ lazy: true }).findOne(e[entity], { where: { id: 1 } });
        expect(await lazy.club).toMatchObject({ id: 99 });
      }, 60000);
    });

    it("a key without a name of its own is saved as it was read", async () => {
      await em.query("INSERT INTO rk_lodge (id, old_club, club) VALUES (1, 99, 7)");
      const lodge = await em.findOne(e.Lodge, { where: { id: 1 } });
      expect(lodge).toMatchObject({ clubId: 99, club_club: 7 });
      await em.save(e.Lodge, lodge);
      expect(await em.query("SELECT * FROM rk_lodge")).toEqual([{ id: 1, old_club: 99, club: 7 }]);
      const buf = em.buffer();
      const tracked = await buf.findOne(e.Lodge, { where: { id: 1 }, relations: ["club"] });
      expect(tracked).toMatchObject({ clubId: 99, club: { id: 7 } });
      tracked.club = await buf.findOne(e.Club, { where: { id: 8 } });
      await buf.flush();
      expect(await em.query("SELECT * FROM rk_lodge")).toEqual([{ id: 1, old_club: 99, club: 8 }]);
    }, 60000);

    describe("a join column declared under its own name", () => {
      const shelves = () => em.query("SELECT id, club_id, full_name, host_id FROM rk_shelf ORDER BY id");
      beforeEach(() => em.query("INSERT INTO rk_shelf (id, club_id, full_name, host_id) VALUES (1, 7, 'a', 99)"), 60000);

      it("every read puts the key into the property", async () => {
        const row = { id: 1, club_id: 7, full_name: "a", next_id: 2, host_id: 99 };
        const where = { id: 1 };
        const club = expect.objectContaining({ id: 7 });
        expect({ ...(await em.findOne(e.Shelf, { where })) }).toEqual(row);
        expect({ ...(await em.findOne(e.Shelf, { where, relations: ["club"] })) }).toEqual({ ...row, club });
        expect(await em.findOne(e.Shelf, { where, relations: ["club", "guest"] })).toMatchObject({ club, guest: club });
        expect((await em.findWithCursor(e.Shelf, { relations: ["guest"], take: 9 })).data).toMatchObject([{ ...row, guest: club }]);
        const query = em.createQueryBuilder(e.Shelf, "s").leftJoinRelationAndSelect("club", "c");
        expect(await query.getMany()).toMatchObject([{ club_id: 7, full_name: "a", club }]);
        expect(await em.find(e.Shelf, { where: { club_id: 7 }, select: ["id", "club_id"] })).toMatchObject([{ club_id: 7 }]);
      }, 60000);

      it("a changed key is saved", async () => {
        const shelf = await em.findOne(e.Shelf, { where: { id: 1 } });
        shelf.club_id = 8;
        await em.save(e.Shelf, shelf);
        expect(await shelves()).toEqual([{ id: 1, club_id: 8, full_name: "a", host_id: 99 }]);
        await em.saveMany(e.Shelf, [{ ...shelf, club_id: 7 }]);
        expect(await shelves()).toEqual([{ id: 1, club_id: 7, full_name: "a", host_id: 99 }]);
        await em.save(e.Shelf, { id: 1, clubId: 8 });
        expect(await shelves()).toEqual([{ id: 1, club_id: 8, full_name: "a", host_id: 99 }]);
      }, 60000);

      it("a write buffer writes what changed and loads the relation on access", async () => {
        const buf = em.buffer();
        const shelf = await buf.findOne(e.Shelf, { where: { id: 1 }, relations: ["club"] });
        expect(await buf.flush()).toMatchObject({ updates: 0 });
        shelf.club = await buf.findOne(e.Club, { where: { id: 8 } });
        expect(await buf.flush()).toMatchObject({ updates: 1 });
        expect(shelf.club_id).toBe(8);
        expect(await shelves()).toEqual([{ id: 1, club_id: 8, full_name: "a", host_id: 99 }]);
        const lazy = await em.buffer({ lazy: true }).findOne(e.Shelf, { where: { id: 1 } });
        expect([(await lazy.club).id, (await lazy.guest).id]).toEqual([8, 8]);
        const stub = em.buffer({ lazy: true }).getReference(e.Shelf, 1);
        expect(await stub.club).toMatchObject({ id: 8 });
      }, 60000);

      it.each([["shelves", "clubId"], ["guests", "guestKey"]])("a cascade through %s writes the key into the property alone", async (collection, shadow) => {
        const added = { id: 2, full_name: "b" };
        // The key the caller stated under the relation's name gives way too.
        const moved = { id: 1, [shadow]: 99 };
        await em.save(e.Club, { id: 8, [collection]: [added, moved] });
        expect(added).toEqual({ id: 2, full_name: "b", club_id: 8 });
        expect(moved).toMatchObject({ club_id: 8 });
        expect((await shelves()).map((row: any) => row.club_id)).toEqual([8, 8]);

        const club = await em.findOne(e.Club, { where: { id: 8 }, relations: [collection] });
        await em.save(e.Club, { id: 7, [collection]: club[collection] });
        expect(Object.keys(club[collection][0])).not.toContain(shadow);
        expect((await shelves()).map((row: any) => row.club_id)).toEqual([7, 7]);
      }, 60000);

      it("every write takes the relation when the row states a key too", async () => {
        const row = { id: 2, club_id: 7, club: { id: 8 } };
        await em.insertMany(e.Shelf, [{ ...row }]);
        const stored = async () => (await shelves()).find((shelf: any) => shelf.id === 2).club_id;
        expect(await stored()).toBe(8);
        await em.save(e.Shelf, { ...row, club: { id: 7 } });
        expect(await stored()).toBe(7);
        await em.upsert(e.Shelf, { ...row }, ["id"]);
        expect(await stored()).toBe(8);
      }, 60000);

      it("a primary key made of join columns is read", async () => {
        await em.save(e.Link, { up: { id: 7 }, down: { id: 8 }, depth: 1 });
        const link = await em.findOne(e.Link, { where: { ancestor: 7 }, relations: ["down"] });
        expect(link).toMatchObject({ ancestor: 7, descendant: 8, depth: 1, down: { id: 8 } });
        await em.save(e.Link, { ...link, depth: 2 });
        expect(await em.query("SELECT * FROM rk_link")).toEqual([{ ancestor: 7, descendant: 8, depth: 2 }]);
      }, 60000);
    });

    it("a @OneToOne keeps its key apart too", async () => {
      await em.save(e.Locker, { id: 1, hostId: 99, hostRef: 7 });
      await em.save(e.Locker, { id: 1, hostId: 8 });
      const locker = await em.findOne(e.Locker, { where: { id: 1 }, relations: ["host"] });
      expect(locker).toMatchObject({ hostId: 8, hostRef: 7, host: { id: 7 } });
      expect(await em.query("SELECT old_host, host_ref FROM rk_locker")).toEqual([{ old_host: 8, host_ref: 7 }]);
    }, 60000);

    it("relations are read by the declared property", async () => {
      const clubsOf = async (Entity: any) =>
        (await em.findWithCursor(Entity, { relations: ["club"], take: 9 })).data.map((item: any) => item.club?.id ?? null);
      await em.insertMany(e.Seat, [{ id: 1, clubRef: 7 }, { id: 2, clubRef: null }]);
      await em.save(e.Leg, { id: 1, seat: { id: 1 } });
      expect(await clubsOf(e.Seat)).toEqual([7, null]);
      expect(await em.find(e.Leg, { relations: ["seat.club"] })).toMatchObject([{ seat: { club: { id: 7 } } }]);

      await em.save(e.Van, { id: 1, clubRef: 7, clubId: 99 });
      await em.save(e.Van, { id: 2, clubId: 99 });
      expect(await clubsOf(e.Car)).toEqual([7, null]);

      await em.save(e.Lion, { id: 1, club: { id: 7 } });
      await em.save(e.Bear, { id: 2, club: { id: 8 } });
      await em.save(e.Beast, { id: 3, club: { id: 99 } });
      expect(await clubsOf(e.Beast)).toEqual([7, 8, 99]);
    }, 60000);

    it("a subclass row saved through its root keeps the key its class declares", async () => {
      const { Beast, Lion, Bear, Car, Van } = e;
      const make = (Class: any, values: object) => Object.assign(new Class(), values);
      const keys = (table: string) => em.query(`SELECT id, club_ref FROM ${table} ORDER BY id`);
      await em.saveMany(Beast, [make(Lion, { id: 1, clubRef: 7 }), make(Bear, { id: 2, clubId: 8 })]);
      await em.save(Car, make(Van, { id: 1, clubRef: 7, clubId: 99 }));
      const [lion, bear] = await em.find(Beast, { orderBy: { id: "ASC" } });
      expect([lion.clubRef, bear.clubId]).toEqual([7, 8]);
      await em.saveMany(Beast, [lion, bear]);
      await em.save(Car, await em.findOne(Van, { where: { id: 1 } }));
      expect(await keys("rk_beast")).toEqual([{ id: 1, club_ref: 7 }, { id: 2, club_ref: 8 }]);
      expect(await keys("rk_car")).toEqual([{ id: 1, club_ref: 7 }]);

      lion.clubRef = 99;
      const buf = em.buffer();
      const tracked = await buf.findOne(Beast, { where: { id: 2 } });
      tracked.clubId = 99;
      await buf.flush();
      await em.save(Beast, lion);
      expect(await keys("rk_beast")).toEqual([{ id: 1, club_ref: 99 }, { id: 2, club_ref: 99 }]);
    }, 60000);

    it("a cascade moves a row whose primary key has the join column", async () => {
      await em.insertMany(e.Slot, [{ clubRef: 7, slot: 1 }, { clubRef: 7, slot: 2 }]);
      await em.save(e.Slot, { clubRef: 7, slot: 1, club: { id: 8 } });
      await em.save(e.Club, { id: 8, slots: [{ clubRef: 7, slot: 2 }] });
      expect(await em.query("SELECT club_ref, slot FROM rk_slot ORDER BY slot")).toEqual([
        { club_ref: 8, slot: 1 }, { club_ref: 8, slot: 2 },
      ]);
    }, 60000);

    it("a cascade writes the key of the parent, not one converted for a write", async () => {
      await em.save(e.Club, { id: 7, onces: [{ id: 1 }] });
      expect(await em.query("SELECT id, club_ref FROM rk_once")).toEqual([{ id: 1, club_ref: 7 }]);
    }, 60000);

    it.each([
      ["Pup", "club_ref"],
      ["Kit", "clubKey"],
      ["Cub", "clubId"],
    ] as const)("save() stores another relation of a JOINED %s that declares the join column of its root as %s", async (entity, key) => {
      const stored = async () =>
        (await em.query("SELECT id, club_ref FROM rk_pet ORDER BY id")).map((row: any) => row.club_ref);
      const read = (id: number) => em.findOne(e[entity], { where: { id } });
      for (const id of [1, 2, 3]) await em.save(e[entity], { id, club: { id: 7 } });
      expect(await read(1)).toMatchObject({ [key]: 7 });

      await em.save(e[entity], Object.assign(await read(1), { club: { id: 8 } }));
      await em.save(e[entity], Object.assign(await read(2), { club: null }));
      await em.save(e[entity], { id: 4, [key]: 7, club: { id: 8 } });
      expect(await stored()).toEqual([8, null, 7, 8]);
      expect(await read(1)).toMatchObject({ [key]: 8 });
      expect(await read(2)).toMatchObject({ [key]: null });

      // Only the root's table has the column, so a read through the root
      // gives the same key and relation, and saving them changes nothing.
      const { table } = { Pup: { table: "rk_pup" }, Kit: { table: "rk_kit" }, Cub: { table: "rk_cub" } }[entity];
      expect(Object.keys((await em.query(`SELECT * FROM ${table}`))[0])).toEqual(["id"]);
      await em.save(e.Pet, await em.findOne(e.Pet, { where: { id: 3 } }));
      expect(await read(3)).toMatchObject({ [key]: 7 });
      const page = await em.findWithCursor(e.Pet, { where: { id: 3 }, relations: ["club"], take: 1 });
      expect(page.data).toMatchObject([{ id: 3, [key]: 7, club: { id: 7 } }]);
      await em.save(e.Pet, page.data[0]);
      expect(await read(3)).toMatchObject({ [key]: 7 });
    }, 60000);

    it("delete() cascades to the row a declared join column names", async () => {
      await em.save(e.Cell, { id: 1, hostRef: 8 });
      await em.delete(e.Cell, { id: 1 });
      expect(await em.query("SELECT id FROM rk_club ORDER BY id")).toEqual([{ id: 7 }, { id: 99 }]);
    }, 60000);

    describe.each([
      { shape: "declared", entity: "Swap", table: "rk_swap", children: "swaps", hosted: "swap" },
      { shape: "undeclared", entity: "Trade", table: "rk_trade", children: "trades", hosted: "trade" },
      { shape: "given as an option", entity: "Deal", table: "rk_deal", children: "deals", hosted: "deal" },
    ] as const)("join columns named like other properties, $shape", ({ entity, table, children, hosted }) => {
      const rows = () => em.query(`SELECT id, spare, old_spare, extra, old_extra FROM ${table} ORDER BY id`);
      const row = (id: number, spare: any, old_spare: any, extra: any = null, old_extra: any = null) => ({
        id, spare, old_spare, extra, old_extra,
      });
      const insert = (...values: Parameters<typeof row>) => {
        const literals = Object.values(row(...values)).map((value) => value ?? "NULL");
        return em.query(`INSERT INTO ${table} (id, spare, old_spare, extra, old_extra) VALUES (${literals.join(", ")})`);
      };

      it("reads and joins", async () => {
        await insert(1, 7, 99, 8, 99);
        await insert(2, 99, 7, null, 8);
        const item = await em.findOne(e[entity], { where: { id: 1 } });
        expect(item).toMatchObject({ spare: 99, extra: 99 });
        await em.save(e[entity], item);
        expect(await rows()).toEqual([row(1, 7, 99, 8, 99), row(2, 99, 7, null, 8)]);
        const clubs = async (read: Promise<any[]>) =>
          (await read).map((item) => [item.id, item.club.id]).sort((a, b) => a[0] - b[0]);
        const expected = [[1, 7], [2, 99]];
        expect(await clubs(em.find(e[entity], { relations: ["club"] }))).toEqual(expected);
        expect(await clubs(em.findWithCursor(e[entity], { relations: ["club"], take: 9 }).then((r: any) => r.data))).toEqual(expected);
        expect(await clubs(em.createQueryBuilder(e[entity], "s").leftJoinRelationAndSelect("club", "c").getMany())).toEqual(expected);
        const having = em.createQueryBuilder(e[entity], "s").whereHas("club", (qb: any) => qb.where("id", 7));
        expect(await having.getMany()).toMatchObject([{ id: 1 }]);
      }, 60000);

      it("a null key loads nothing", async () => {
        await insert(1, null, 99, null, 99);
        expect((await em.findWithCursor(e[entity], { relations: ["club", "host"], take: 9 })).data).toMatchObject([{ club: null, host: null }]);
        const item = await em.buffer({ lazy: true }).findOne(e[entity], { where: { id: 1 } });
        expect(await item.club).toBeUndefined();
        expect(await item.host).toBeUndefined();
      }, 60000);

      it("a write buffer loads relations on access", async () => {
        await insert(1, 7, 99, 8, 99);
        await insert(2, 99, 7, null, 8);
        const buf = em.buffer({ lazy: true });
        expect(await (await buf.findOne(e.Club, { where: { id: 7 } }))[children]).toMatchObject([{ id: 1 }]);
        expect(await (await buf.findOne(e.Club, { where: { id: 8 } }))[hosted]).toMatchObject({ id: 1 });
        const item = await em.buffer({ lazy: true }).findOne(e[entity], { where: { id: 1 } });
        expect(await item.club).toMatchObject({ id: 7 });
        expect(await item.host).toMatchObject({ id: 8 });
      }, 60000);

      it("save() cascades leave the other columns alone", async () => {
        await em.save(e.Club, { id: 7, [children]: [{ id: 1, spare: 99 }], [hosted]: { id: 2, extra: 99 } });
        await em.save(e[entity], { id: 3, spare: 99, club: { id: 55 } });
        expect(await rows()).toEqual([row(1, 7, 99), row(2, null, null, 7, 99), row(3, 55, 99)]);
        expect(await em.query("SELECT id FROM rk_club WHERE id = 55")).toEqual([{ id: 55 }]);
      }, 60000);

      it("delete() cascades to the rows the key names", async () => {
        await insert(1, 7, 99);
        await insert(2, 99, 7);
        await insert(3, null, null, 8, 99);
        await em.delete(e.Club, { id: 7 });
        expect(await rows()).toEqual([row(2, 99, 7), row(3, null, null, 8, 99)]);
        await em.delete(e[entity], { id: 3 });
        expect(await em.query("SELECT id FROM rk_club ORDER BY id")).toEqual([{ id: 99 }]);
      }, 60000);
    });

    it("a cascade writes a key the relation property itself declares", async () => {
      await em.save(e.Club, { id: 7, notes: [{ id: 1, clubId: 99 }] });
      const buf = em.buffer();
      const club = await buf.findOne(e.Club, { where: { id: 7 }, relations: ["notes"] });
      club.notes.push(Object.assign(new e.Note(), { id: 2, clubId: 99 }));
      expect(JSON.stringify(buf.preview())).toContain('"clubId":99');
      await buf.flush();
      expect(await em.query("SELECT id, old_club, club_ref FROM rk_note ORDER BY id")).toEqual([
        { id: 1, old_club: 99, club_ref: 7 }, { id: 2, old_club: 99, club_ref: 7 },
      ]);
    }, 60000);
  });
}
