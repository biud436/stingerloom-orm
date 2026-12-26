/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A row that states a relation and the declared column of its foreign key:
 * every write takes the key of the relation, as save() does.
 *
 * insertMany(), insertManyAndReturn(), the upsert family, the insert builder
 * and a saveMany() that inserts rows with a generated key took the declared
 * column. A row that was read holds its old key there, so giving it another
 * related row had no effect on those paths.
 */
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import {
  Column,
  Entity,
  ManyToOne,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { WriteExecutor } from "../../../src/core/entity-manager/WriteExecutor";
import { TransactionSessionManager } from "../../../src/dialects/TransactionSessionManager";
import { createTestConnection } from "./test-connection";

const TABLES = ["sk_sticker", "sk_label", "sk_badge", "sk_guest", "sk_ticket", "sk_seat", "sk_pass", "sk_plot", "sk_shed", "sk_path", "sk_club", "sk_zone"];

function define() {
  @Entity({ name: "sk_club" })
  class Club {
    @PrimaryColumn({ type: "int" }) id!: number;
  }

  @Entity({ name: "sk_zone" })
  class Zone {
    @PrimaryColumn({ type: "int" }) region!: number;
    @PrimaryColumn({ type: "int" }) no!: number;
  }

  /** A generated key, and a `@ManyToOne` and an owning `@OneToOne` whose join columns are declared. */
  @Entity({ name: "sk_seat" })
  class Seat {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "club_ref" }) clubRef!: number | null;
    @ManyToOne(() => Club, () => undefined as any)
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
    @Column({ type: "int", nullable: true }) guestId!: number | null;
    @OneToOne(() => Club)
    @RelationColumn({ name: "guestId", nullable: true })
    guest!: any;
  }

  /** The declared join column is the primary key. */
  @Entity({ name: "sk_pass" })
  class Pass {
    @PrimaryColumn({ type: "int" }) clubId!: number;
    @ManyToOne(() => Club, () => undefined as any)
    @RelationColumn({ name: "clubId" })
    club!: any;
    @Column({ type: "varchar", length: 20, nullable: true }) label!: string | null;
  }

  /** A key over two declared columns. */
  @Entity({ name: "sk_plot" })
  class Plot {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "zone_region" }) zoneRegion!: number | null;
    @Column({ type: "int", nullable: true, name: "zone_no" }) zoneNo!: number | null;
    @ManyToOne(() => Zone, () => undefined as any)
    @RelationColumn([
      { name: "zone_region", referencedColumn: "region", nullable: true },
      { name: "zone_no", referencedColumn: "no", nullable: true },
    ])
    zone!: any;
  }

  /** Only one of the key's columns is declared. */
  @Entity({ name: "sk_shed" })
  class Shed {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "zone_region" }) zoneRegion!: number | null;
    @ManyToOne(() => Zone, () => undefined as any)
    @RelationColumn([
      { name: "zone_region", referencedColumn: "region", nullable: true },
      { name: "zone_no", referencedColumn: "no", nullable: true },
    ])
    zone!: any;
  }

  /** Two keys that share the undeclared column `region`. */
  @Entity({ name: "sk_path" })
  class Path {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "from_no" }) fromNo!: number | null;
    @ManyToOne(() => Zone, () => undefined as any)
    @RelationColumn([
      { name: "region", referencedColumn: "region", nullable: true },
      { name: "from_no", referencedColumn: "no", nullable: true },
    ])
    from!: any;
    @ManyToOne(() => Zone, () => undefined as any)
    @RelationColumn([
      { name: "region", referencedColumn: "region", nullable: true },
      { name: "to_no", referencedColumn: "no", nullable: true },
    ])
    to!: any;
  }

  /** Reads give the key as text with a prefix that nothing takes off again. */
  @Entity({ name: "sk_label" })
  class Label {
    @PrimaryColumn({ type: "int", transformer: { from: (value: unknown) => `#${value}` } as any }) id!: any;
  }

  @Entity({ name: "sk_sticker" })
  class Sticker {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "label_ref" }) labelRef!: number | null;
    @ManyToOne(() => Label, () => undefined as any)
    @RelationColumn({ name: "label_ref", nullable: true })
    label!: any;
  }

  /** The relation is loaded on access. */
  @Entity({ name: "sk_ticket" })
  class Ticket {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", nullable: true, name: "club_ref" }) clubRef!: number | null;
    @ManyToOne(() => Club, () => undefined as any, { lazy: true })
    @RelationColumn({ name: "club_ref", nullable: true })
    club!: any;
  }

  @Entity({ name: "sk_guest" })
  class Guest {
    @PrimaryGeneratedColumn("uuid") id!: string;
  }

  /** A generated key that is also the key of the related row. */
  @Entity({ name: "sk_badge" })
  class Badge {
    @PrimaryGeneratedColumn("uuid") id!: string;
    @OneToOne(() => Guest)
    @RelationColumn({ name: "id" })
    guest!: any;
  }

  return { Club, Zone, Seat, Pass, Plot, Shed, Path, Label, Sticker, Ticket, Guest, Badge };
}

export function defineStatedKeySuite(label: string, options: () => Record<string, any>): void {
  describe(`[Integration][${label}] a row that states a relation and its declared key`, () => {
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
      await em.insertMany(e.Club, [7, 8, 9].map((id) => ({ id })));
      await em.insertMany(e.Zone, [{ region: 1, no: 1 }, { region: 2, no: 1 }, { region: 2, no: 2 }]);
    }, 60000);

    afterAll(async () => {
      for (const table of TABLES) await em?.query(`DROP TABLE IF EXISTS ${table}`);
      await conn?.cleanup();
    }, 60000);

    beforeEach(async () => {
      for (const Target of [e.Seat, e.Pass, e.Plot, e.Shed, e.Path, e.Sticker, e.Label, e.Ticket, e.Badge, e.Guest]) await em.clear(Target);
    });
    afterEach(() => jest.restoreAllMocks());

    /** Every way to insert one or more rows. */
    const inserts: Array<[string, (Target: any, rows: any[]) => Promise<unknown>]> = [
      ["save()", async (T, rows) => { for (const row of rows) await em.save(T, row); }],
      ["saveMany()", (T, rows) => em.saveMany(T, rows)],
      ["insertMany()", (T, rows) => em.insertMany(T, rows)],
      ["upsert()", async (T, rows) => { for (const [i, row] of rows.entries()) await em.upsert(T, keyed(T, row, i)); }],
      ["insertIgnore()", async (T, rows) => { for (const [i, row] of rows.entries()) await em.insertIgnore(T, keyed(T, row, i)); }],
      ["batchUpsert()", (T, rows) => em.batchUpsert(T, rows.map((row, i) => keyed(T, row, i)))],
      ["createInsertBuilder()", (T, rows) => em.createInsertBuilder(T).values(rows).execute()],
      ["a write buffer", async (T, rows) => {
        const buffer = em.buffer();
        for (const row of rows) buffer.persist(Object.assign(new T(), row));
        await buffer.flush();
      }],
    ];
    const keyed = (Target: any, row: any, i: number) => (Target === e.Pass || Target === e.Badge ? row : { id: 100 + i, ...row });

    describe.each(inserts)("%s", (name, insert) => {
      it("takes the key of the relation, whatever form it has", async () => {
        await insert(e.Seat, [
          { clubRef: 7, club: { id: 8 }, guestId: 7, guest: { id: 9 } },
          { clubRef: 7, club: 8, guestId: null, guest: null },
          { clubRef: 7 },
          { club: { id: 9 } },
        ]);
        const seats = await em.find(e.Seat, { orderBy: { id: "ASC" } });
        expect(seats.map((seat: any) => [seat.clubRef, seat.guestId])).toEqual([[8, 9], [8, null], [7, null], [9, null]]);
      });

      // A read leaves `null` beside the key when the related row is
      // soft-deleted. save() and a buffer take it for a cleared relation.
      it("does with an empty relation beside a key what it did before", async () => {
        const clears = name === "save()" || name === "a write buffer";
        await insert(e.Seat, [{ clubRef: 7, club: null }]);
        expect((await em.findOne(e.Seat, { where: {} })).clubRef).toBe(clears ? null : 7);
        await insert(e.Plot, [{ zoneRegion: 1, zoneNo: 1, zone: null }]);
        const [plot] = await em.find(e.Plot, {});
        expect([plot.zoneRegion, plot.zoneNo]).toEqual(clears ? [null, null] : [1, 1]);
      });

      it("keeps or clears a key over several columns as a whole when one is declared", async () => {
        await insert(e.Shed, [{ zoneRegion: 1, zone_no: 1, zone: null }]);
        const [shed] = await em.query("SELECT zone_region, zone_no FROM sk_shed");
        const clears = name === "save()" || name === "a write buffer";
        expect([shed.zone_region, shed.zone_no]).toEqual(clears ? [null, null] : [1, 1]);
        await em.clear(e.Shed);
        await insert(e.Shed, [{ zoneRegion: 1, zone: { region: 2, no: 2 } }, { zone: null }]);
        const sheds = await em.query("SELECT zone_region, zone_no FROM sk_shed ORDER BY id");
        expect(sheds.map((row: any) => [row.zone_region, row.zone_no])).toEqual([[2, 2], [null, null]]);
      });

      it("takes a primary key that a relation holds too from the related row", async () => {
        const [guest, other] = [randomUUID(), randomUUID()];
        await em.insertMany(e.Guest, [{ id: guest }, { id: other }]);
        await insert(e.Badge, [{ guest: { id: guest } }, { guest: { id: other } }]);
        expect((await em.find(e.Badge, {})).map((badge: any) => badge.id).sort()).toEqual([guest, other].sort());
      });

      it("keeps the declared key when the relation states none", async () => {
        await insert(e.Seat, [{ clubRef: 7, club: undefined }, { clubRef: null }]);
        const seats = await em.find(e.Seat, { orderBy: { id: "ASC" } });
        expect(seats.map((seat: any) => seat.clubRef)).toEqual([7, null]);
      });

      it("takes each column of a key over several columns", async () => {
        await insert(e.Plot, [
          { zoneRegion: 1, zoneNo: 1, zone: { region: 2, no: 2 } },
          { zoneRegion: null, zoneNo: null, zone: null },
          { zoneRegion: 1, zoneNo: 1 },
        ]);
        const plots = await em.find(e.Plot, { orderBy: { id: "ASC" } });
        expect(plots.map((plot: any) => [plot.zoneRegion, plot.zoneNo])).toEqual([[2, 2], [null, null], [1, 1]]);
      });
    });

    it.each<[string, (rows: any[]) => Promise<unknown>]>([
      ["save()", async (rows) => { for (const row of rows) await em.save(e.Ticket, row); }],
      ["saveMany()", (rows) => em.saveMany(e.Ticket, rows)],
      ["upsert()", async (rows) => { for (const row of rows) await em.upsert(e.Ticket, row); }],
      ["batchUpsert()", (rows) => em.batchUpsert(e.Ticket, rows)],
      ["insertMany()", async (rows) => {
        await em.clear(e.Ticket);
        await em.insertMany(e.Ticket, rows);
      }],
    ])("%s does not load a lazy relation to write its key", async (_name, write) => {
      await em.insertMany(e.Ticket, [{ clubRef: 7 }, { clubRef: 8 }]);
      const tickets = await em.find(e.Ticket, { orderBy: { id: "ASC" } });
      tickets[0].clubRef = 9;
      tickets[1].club = { id: 7 };
      const query = jest.spyOn(TransactionSessionManager.prototype, "query");
      await write(tickets);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const statements = query.mock.calls.map(([statement]: any[]) => String(statement?.text ?? statement?.sql ?? statement));
      expect(statements.filter((text) => /FROM\s+\S*sk_club/i.test(text))).toEqual([]);
      const stored = await em.find(e.Ticket, { orderBy: { id: "ASC" } });
      expect(stored.map((ticket: any) => ticket.clubRef)).toEqual([9, 7]);
    });

    it("an upsert that states part of a key and an empty relation clears the rest", async () => {
      const key = async () => {
        const [shed] = await em.query("SELECT zone_region, zone_no FROM sk_shed");
        return [shed.zone_region, shed.zone_no];
      };
      for (const upsert of [(row: any) => em.upsert(e.Shed, row), (row: any) => em.batchUpsert(e.Shed, [row])]) {
        await em.clear(e.Shed);
        await em.insertMany(e.Shed, [{ id: 5, zone: { region: 2, no: 2 } }]);
        await upsert({ id: 5, zoneRegion: 1, zone: null });
        expect(await key()).toEqual([1, null]);
        await upsert({ id: 5, zoneRegion: 2, zone_no: 2, zone: null });
        expect(await key()).toEqual([2, 2]);
      }
    });

    it("a related row goes before the key an empty relation left in a shared column", async () => {
      const bulk = inserts.filter(([name]) => !["save()", "a write buffer"].includes(name));
      for (const [name, insert] of bulk) {
        await em.clear(e.Path);
        await insert(e.Path, [{ region: 1, fromNo: 1, to_no: 1, from: null, to: { region: 2, no: 2 } }]);
        const [path] = await em.query("SELECT region, from_no, to_no FROM sk_path");
        expect([name, path.region, path.from_no, path.to_no]).toEqual([name, 2, 1, 2]);
      }
    });

    it("a related object without its key leaves the declared key alone", async () => {
      for (const [name, insert] of inserts) {
        if (name === "a write buffer") continue; // refuses such an object
        await em.clear(e.Seat);
        await insert(e.Seat, [{ clubRef: 7, club: {} }]);
        expect([name, (await em.findOne(e.Seat, { where: {} })).clubRef]).toEqual([name, 7]);
      }
    });

    it("insertManyAndReturn() returns the key it stored", async () => {
      if (!em.getDriver().supportsInsertReturning?.() && !em.getDriver().supportsReturning?.()) return;
      const [seat] = await em.insertManyAndReturn(e.Seat, [{ clubRef: 7, club: { id: 8 } }]);
      expect(seat.clubRef).toBe(8);
    });

    it("a row that was read, given another related row, is upserted with that row's key", async () => {
      await em.save(e.Seat, { clubRef: 7 });
      const seats = await em.find(e.Seat, { relations: ["club"] });
      seats[0].club = { id: 9 };
      await em.upsert(e.Seat, seats[0]);
      expect((await em.findOne(e.Seat, { where: { id: seats[0].id } })).clubRef).toBe(9);
      seats[0].club = { id: 8 };
      await em.batchUpsert(e.Seat, seats);
      expect((await em.findOne(e.Seat, { where: { id: seats[0].id } })).clubRef).toBe(8);
    });

    it("a row that was read keeps a key that reads convert and writes do not", async () => {
      await em.query("INSERT INTO sk_label (id) VALUES (7)");
      await em.query("INSERT INTO sk_sticker (id, label_ref) VALUES (1, 7)");
      const read = async () => (await em.find(e.Sticker, { relations: ["label"], orderBy: { id: "ASC" } }))[0];
      expect((await read()).label).toEqual({ id: "#7" });
      await em.upsert(e.Sticker, await read());
      await em.batchUpsert(e.Sticker, [await read()]);
      await em.insertMany(e.Sticker, [{ ...(await read()), id: 2 }]);
      const rows = await em.query("SELECT label_ref FROM sk_sticker");
      expect(rows.map((row: any) => Number(row.label_ref))).toEqual([7, 7]);
    });

    it("the conflict key of an upsert is the relation's too", async () => {
      await em.insertMany(e.Pass, [{ clubId: 7, label: "seven" }, { clubId: 8, label: "eight" }]);
      await em.upsert(e.Pass, { clubId: 7, club: { id: 8 }, label: "new" }, ["clubId"]);
      const passes = await em.find(e.Pass, { orderBy: { clubId: "ASC" } });
      expect(passes.map((pass: any) => [pass.clubId, pass.label])).toEqual([[7, "seven"], [8, "new"]]);
    });

    it("the insert builder returns the row it stored when it reads it back by key", async () => {
      if (options().type !== "mysql") return;
      jest.spyOn(WriteExecutor.prototype as any, "supportsInsertReturning").mockReturnValue(false);
      await em.insertMany(e.Pass, [{ clubId: 7, label: "seven" }]);
      const written = await em.createInsertBuilder(e.Pass).values([{ clubId: 7, club: { id: 8 }, label: "new" }]).executeAndReturn();
      expect(written.map((pass: any) => [pass.clubId, pass.label])).toEqual([[8, "new"]]);
    });
  });
}
