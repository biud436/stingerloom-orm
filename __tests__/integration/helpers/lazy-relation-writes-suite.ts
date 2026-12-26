/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Writing a row whose lazy relation nobody has loaded: the relation states
 * nothing, so the write leaves the related row alone and does not query it.
 *
 * Reading the relation returned the promise of a load that had just started.
 * save() took it for a related object without a key, and a cascade stored an
 * empty row for it on every save.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { TransactionSessionManager } from "../../../src/dialects/TransactionSessionManager";
import { createTestConnection } from "./test-connection";

function define() {
  @Entity({ name: "lrw_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, nullable: true }) name!: string | null;
    @OneToMany(() => Cat, { mappedBy: "owner", cascade: true, lazy: true } as any) cats!: any;
  }

  /** The cascade saves the owner. */
  @Entity({ name: "lrw_cat" })
  class Cat {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @Column({ type: "int", nullable: true, name: "owner_ref" }) ownerRef!: number | null;
    @ManyToOne(() => Owner, () => undefined as any, { lazy: true, cascade: true } as any)
    @RelationColumn({ name: "owner_ref", nullable: true })
    owner!: any;
  }

  /** The cascade leaves the owner alone, and the join column is not declared. */
  @Entity({ name: "lrw_hen" })
  class Hen {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @ManyToOne(() => Owner, () => undefined as any, { lazy: true })
    @RelationColumn({ name: "owner_id", nullable: true })
    owner!: any;
  }

  @Entity({ name: "lrw_room" })
  class Room {
    @PrimaryColumn({ type: "int", name: "owner_id" }) ownerId!: number;
    @PrimaryColumn({ type: "int" }) no!: number;
  }

  /** A lazy relation on a column that another relation's key holds too. */
  @Entity({ name: "lrw_stay" })
  class Stay {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Owner, () => undefined as any, { lazy: true })
    @RelationColumn({ name: "owner_id", nullable: true })
    owner!: any;
    @ManyToOne(() => Room, () => undefined as any)
    @RelationColumn([
      { name: "owner_id", referencedColumn: "owner_id", nullable: true },
      { name: "room_no", referencedColumn: "no", nullable: true },
    ])
    room!: any;
  }

  return { Owner, Cat, Hen, Room, Stay };
}

export function defineLazyRelationWritesSuite(label: string, options: () => Record<string, any>): void {
  describe(`[Integration][${label}] writing a row with an unloaded lazy relation`, () => {
    let conn: any;
    let em: any;
    let e: ReturnType<typeof define>;
    let owners: any[];

    beforeAll(async () => {
      conn = await createTestConnection(
        { ...options(), synchronize: true, logging: false, unknownWriteKeys: "throw" },
        () => {
          e = define();
          return { entities: Object.values(e) };
        },
      );
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);

    afterAll(async () => {
      for (const table of ["lrw_cat", "lrw_hen", "lrw_stay", "lrw_room", "lrw_owner"]) await em?.query(`DROP TABLE IF EXISTS ${table}`);
      await conn?.cleanup();
    }, 60000);

    beforeEach(async () => {
      for (const Target of [e.Cat, e.Hen, e.Stay, e.Room, e.Owner]) await em.clear(Target);
      owners = [await em.save(e.Owner, { name: "ann" }), await em.save(e.Owner, { name: "bob" })];
      await em.save(e.Cat, { name: "tom", ownerRef: owners[0].id });
      await em.save(e.Hen, { name: "pia", owner: { id: owners[0].id } });
    });
    afterEach(() => jest.restoreAllMocks());

    const ownerNames = async () => (await em.find(e.Owner, { orderBy: { id: "ASC" } })).map((owner: any) => owner.name);
    const keyOf = async (table: string, column: string) =>
      Number((await em.query(`SELECT ${column} AS k FROM ${table}`))[0].k);

    /** Runs `write` and returns the statements that read the owners' table. */
    async function readsOfOwners(write: () => Promise<unknown>): Promise<string[]> {
      const query = jest.spyOn(TransactionSessionManager.prototype, "query");
      await write();
      // A load the write started may still be on its way.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const texts = query.mock.calls.map(([statement]: any[]) => String(statement?.text ?? statement?.sql ?? statement));
      query.mockRestore();
      return texts.filter((text) => /SELECT.*FROM\s+\S*lrw_owner/is.test(text));
    }

    const writes: Array<[string, (Target: any, row: any) => Promise<unknown>]> = [
      ["save()", (T, row) => em.save(T, row)],
      ["saveMany()", (T, row) => em.saveMany(T, [row])],
      ["upsert()", (T, row) => em.upsert(T, row)],
      ["batchUpsert()", (T, row) => em.batchUpsert(T, [row])],
    ];

    describe.each(writes)("%s", (_name, write) => {
      it("stores no owner of its own and does not read one", async () => {
        const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
        const hen = await em.findOne(e.Hen, { where: { name: "pia" } });
        cat.name = "tim";
        hen.name = "pip";
        const reads = await readsOfOwners(async () => {
          await write(e.Cat, cat);
          await write(e.Hen, hen);
        });
        expect(reads).toEqual([]);
        expect(await ownerNames()).toEqual(["ann", "bob"]);
        expect(await keyOf("lrw_cat", "owner_ref")).toBe(owners[0].id);
        expect(await keyOf("lrw_hen", "owner_id")).toBe(owners[0].id);
        expect((await em.findOne(e.Hen, { where: { name: "pip" } })).id).toBe(hen.id);
      });

      it("writes a changed key", async () => {
        const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
        cat.ownerRef = owners[1].id;
        await write(e.Cat, cat);
        expect(await keyOf("lrw_cat", "owner_ref")).toBe(owners[1].id);
        expect(await ownerNames()).toEqual(["ann", "bob"]);
      });
    });

    it("insertMany() copies a row that was read", async () => {
      const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
      cat.id = undefined;
      expect(await readsOfOwners(() => em.insertMany(e.Cat, [cat]))).toEqual([]);
      expect(await em.count(e.Cat, { ownerRef: owners[0].id })).toBe(2);
    });

    it("leaves the relation loadable after a save", async () => {
      const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
      await em.save(e.Cat, cat);
      expect((await cat.owner).name).toBe("ann");
    });

    it("still cascades to an owner that was loaded, or set", async () => {
      const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
      const owner = await cat.owner;
      owner.name = "eve";
      await em.save(e.Cat, cat);
      expect(await ownerNames()).toEqual(["eve", "bob"]);

      const again = await em.findOne(e.Cat, { where: { name: "tom" } });
      again.owner = { name: "new" };
      await em.save(e.Cat, again);
      expect(await ownerNames()).toEqual(["eve", "bob", "new"]);
    });

    it("preload() and merge() take a related object given for it", async () => {
      const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
      const reads = await readsOfOwners(async () => {
        await em.save(e.Cat, await em.preload(e.Cat, { id: cat.id, owner: { id: owners[1].id } }));
      });
      expect(await keyOf("lrw_cat", "owner_ref")).toBe(owners[1].id);
      // The cascade reads the owner it saves; preload() itself loads none.
      expect(reads.length).toBeLessThanOrEqual(1);

      const again = await em.findOne(e.Cat, { where: { name: "tom" } });
      await em.save(e.Cat, em.merge(again, { owner: { id: owners[0].id } }));
      expect(await keyOf("lrw_cat", "owner_ref")).toBe(owners[0].id);
      expect(await ownerNames()).toEqual(["ann", "bob"]);
    });

    it("save() writes the changed key of a row that a flush gave its owner", async () => {
      const buffer = em.buffer();
      const owner = Object.assign(new e.Owner(), { name: "new", cats: [Object.assign(new e.Cat(), { name: "kit" })] });
      buffer.persist(owner);
      await buffer.flush();
      const kit = owner.cats[0];
      expect(Number(kit.ownerRef)).toBe(Number((owner as any).id));
      kit.ownerRef = owners[1].id;
      await em.save(e.Cat, kit);
      expect(Number((await em.findOne(e.Cat, { where: { name: "kit" } })).ownerRef)).toBe(owners[1].id);
    });

    it("does not load it to compare a column it shares with another relation", async () => {
      const ownerId = owners[0].id;
      await em.insertMany(e.Room, [{ ownerId, no: 1 }, { ownerId, no: 2 }]);
      await em.save(e.Stay, { room: { ownerId, no: 1 } });
      const stay = (await em.find(e.Stay, {}))[0];
      stay.room = { ownerId, no: 2 };
      expect(await readsOfOwners(() => em.save(e.Stay, stay))).toEqual([]);
      expect(await keyOf("lrw_stay", "room_no")).toBe(2);
      expect(await keyOf("lrw_stay", "owner_id")).toBe(ownerId);
    });

    it("saves a row whose load has only started", async () => {
      const cat = await em.findOne(e.Cat, { where: { name: "tom" } });
      const loading = cat.owner;
      cat.name = "tim";
      await em.save(e.Cat, cat);
      expect((await loading).name).toBe("ann");
      expect(await ownerNames()).toEqual(["ann", "bob"]);
    });

    it("save() does not load the lazy collection of a managed row", async () => {
      const buffer = em.buffer();
      const owner = await buffer.findOne(e.Owner, { where: { name: "ann" } });
      const query = jest.spyOn(TransactionSessionManager.prototype, "query");
      await em.save(e.Owner, { ...owner });
      await em.save(e.Owner, owner);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const texts = query.mock.calls.map(([statement]: any[]) => String(statement?.text ?? statement?.sql ?? statement));
      expect(texts.filter((text) => text.includes("lrw_cat"))).toEqual([]);
      expect((await owner.cats).map((cat: any) => cat.name)).toEqual(["tom"]);
    });
  });
}
