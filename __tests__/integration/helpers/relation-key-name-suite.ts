/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * An unrelated `@Column` named `${relation}Id`.
 *
 * `clubId` is the property a row states the key of the relation `club` under.
 * When the entity keeps that key in another property, `clubId` is a column
 * like any other: save() wrote its value to the foreign key, and a cascade
 * wrote the parent's key over it.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const TABLES = ["rk_locker", "rk_badge", "rk_tag", "rk_club"];

/** `locker` is the entity under test, `key` the property that holds its foreign key. */
const SHAPES = [
  { shape: "declared under another name", entity: "Locker", table: "rk_locker", key: "clubRef" },
  { shape: "declared under the column's name", entity: "Badge", table: "rk_badge", key: "club_ref" },
  { shape: "named by fkProperty", entity: "Tag", table: "rk_tag", key: "clubKey" },
] as const;

function define() {
  @Entity({ name: "rk_club" })
  class Club {
    @PrimaryColumn({ type: "int" }) id!: number;
    @OneToMany(() => Locker, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) lockers!: any[];
    @OneToMany(() => Badge, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) badges!: any[];
    @OneToMany(() => Tag, { mappedBy: "club", cascade: ["insert", "update", "delete"] }) tags!: any[];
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

  return { Club, Locker, Badge, Tag };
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
      }, 60000);
    });

    it("a @OneToOne keeps its key apart too", async () => {
      await em.save(e.Locker, { id: 1, hostId: 99, hostRef: 7 });
      await em.save(e.Locker, { id: 1, hostId: 8 });
      const locker = await em.findOne(e.Locker, { where: { id: 1 }, relations: ["host"] });
      expect(locker).toMatchObject({ hostId: 8, hostRef: 7, host: { id: 7 } });
      expect(await em.query("SELECT old_host, host_ref FROM rk_locker")).toEqual([{ old_host: 8, host_ref: 7 }]);
    }, 60000);
  });
}
