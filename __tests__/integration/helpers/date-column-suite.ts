/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A `date` column holds a calendar day. Every write stores the local day of
 * the `Date` it is given, and every condition compares by that day, as a
 * PostgreSQL or MySQL DATE column does. SQLite keeps it as `YYYY-MM-DD`.
 */
import "reflect-metadata";
import {
  Column,
  CreateTimestamp,
  Entity,
  Expressions,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  qAlias,
  RelationColumn,
  UniqueIndex,
  UpdateTimestamp,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { rawPipelinePlugin } from "../../../src/core/plugin/raw-pipeline";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["dcs_shift", "dcs_slot", "dcs_holiday", "dcs_event", "dcs_stamp"];

/** The local midnight a `date` column reads as. */
const day = (n: number) => new Date(2027, 0, n);
const text = (n: number) => `2027-01-${String(n).padStart(2, "0")}`;

function defineEntities() {
  @Entity({ name: "dcs_event" })
  @UniqueIndex(["day"])
  class Event {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "date", nullable: true }) day!: Date | null;
    @Column({ type: "datetime", nullable: true }) at!: Date | null;
    @Column({
      type: "date",
      nullable: true,
      transformer: { to: (v: any) => v && v.date, from: (v: any) => v && { date: new Date(v) } },
    })
    ends!: { date: Date } | null;
  }

  @Entity({ name: "dcs_stamp" })
  class Stamp {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @CreateTimestamp({ type: "date" }) made!: Date;
    @UpdateTimestamp({ type: "date" }) changed!: Date;
  }

  @Entity({ name: "dcs_holiday" })
  class Holiday {
    @PrimaryColumn({ type: "date" }) day!: Date;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @OneToMany(() => Shift, { mappedBy: "holiday", cascade: true }) shifts!: any[];
  }

  @Entity({ name: "dcs_shift" })
  class Shift {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) worker!: string;
    @ManyToOne(() => Holiday, (holiday: Holiday) => holiday.shifts)
    @RelationColumn({ name: "holiday_day", type: "date", nullable: true })
    holiday!: any;
  }

  @Entity({ name: "dcs_slot" })
  class Slot {
    @PrimaryColumn({ type: "int" }) room!: number;
    @PrimaryColumn({ type: "date" }) day!: Date;
    @Column({ type: "varchar", length: 40 }) title!: string;
  }

  return { Event, Stamp, Holiday, Shift, Slot };
}

export function defineDateColumnSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: date columns`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;

    /** The days a column holds, as the database writes them. */
    const stored = async (table: string, column = "day"): Promise<Array<string | null>> => {
      const as = { sqlite: column, postgres: `${column}::text`, mysql: `DATE_FORMAT(${column}, '%Y-%m-%d')` };
      const cast = (as as any)[connection().type === "mariadb" ? "mysql" : connection().type!];
      const rows = await em.query(`SELECT ${cast} AS v FROM ${table} ORDER BY ${column}`);
      return rows.map((row: any) => row.v);
    };
    const titles = (rows: any[]) => rows.map((row) => row.title).sort();
    const seed = () => em.saveMany(E.Event, [1, 2, 3].map((n) => ({ title: `e${n}`, day: day(n) })));

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
      em.extend(rawPipelinePlugin());
    }, 30000);

    afterAll(async () => {
      for (const table of TABLES) await dropTestTable(table).catch(() => undefined);
      await conn?.cleanup();
    }, 15000);

    beforeEach(async () => {
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
    });

    describe("writes store the day", () => {
      it("save() inserts and updates", async () => {
        const event = await em.save(E.Event, { title: "a", day: day(1) });
        expect(await stored("dcs_event")).toEqual([text(1)]);
        expect(event.day).toEqual(day(1));
        await em.save(E.Event, { id: event.id, day: day(2) });
        expect(await stored("dcs_event")).toEqual([text(2)]);
        expect((await em.findOne(E.Event, { where: { id: event.id } })).day).toEqual(day(2));
        await em.save(E.Event, { id: event.id, day: null });
        expect(await stored("dcs_event")).toEqual([null]);
      });

      // MySQL has no INSERT ... RETURNING.
      const returning = connection().type === "mysql" ? [] : ["insertManyAndReturn"];
      it.each(["saveMany", "insertMany", ...returning, "batchUpsert"])("%s()", async (method) => {
        const rows = [1, 2].map((n) => ({ title: `e${n}`, day: day(n) }));
        await em[method](E.Event, rows, ...(method === "batchUpsert" ? [["day"]] : []));
        expect(await stored("dcs_event")).toEqual([text(1), text(2)]);
      });

      it("saveMany() of stored rows", async () => {
        const rows = await seed();
        await em.saveMany(E.Event, rows.map((row: any, i: number) => ({ ...row, day: day(11 + i) })));
        expect(await stored("dcs_event")).toEqual([text(11), text(12), text(13)]);
      });

      it("upsert() finds the row of the same day", async () => {
        await em.upsert(E.Event, { title: "a", day: day(1) }, ["day"]);
        await em.upsert(E.Event, { title: "b", day: day(1) }, ["day"]);
        expect(await stored("dcs_event")).toEqual([text(1)]);
        expect(titles(await em.find(E.Event))).toEqual(["b"]);
      });

      it("update(), updateMany() and the builders", async () => {
        const e = qAlias(E.Event, "e") as any;
        await seed();
        await em.update(E.Event, { title: "e1" }, { day: day(11) });
        await em.updateMany(E.Event, { day: day(12) }, { where: { title: "e2" } });
        await em.createUpdateBuilder(e).set({ day: day(13) }).where(e.title.eq("e3")).execute();
        await em.createInsertBuilder(E.Event).values({ title: "e4", day: day(14) }).execute();
        expect(await stored("dcs_event")).toEqual([11, 12, 13, 14].map(text));
        await em.createUpdateBuilder(e).set({ day: day(15) }).where(e.day.eq(day(14))).execute();
        expect(await stored("dcs_event")).toEqual([11, 12, 13, 15].map(text));
      });

      it("a transformer that gives a Date", async () => {
        const event = await em.save(E.Event, { title: "a", ends: { date: day(5) } });
        await em.insertMany(E.Event, [{ title: "b", ends: { date: day(6) } }]);
        expect(await stored("dcs_event", "ends")).toEqual([text(5), text(6)]);
        expect((await em.findOne(E.Event, { where: { ends: { eq: { date: day(5) } } } })).id).toBe(event.id);
        const e = qAlias(E.Event, "e") as any;
        expect(titles(await em.createQueryBuilder(e).where(e.ends.eq(day(6))).getMany())).toEqual(["b"]);
      });

      it("the timestamp decorators", async () => {
        const today = new Date();
        const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const row = await em.save(E.Stamp, { title: "a" });
        await em.saveMany(E.Stamp, [{ title: "b" }, { title: "c" }]);
        await em.insertMany(E.Stamp, [{ title: "d" }]);
        await em.createInsertBuilder(E.Stamp).values({ title: "e" }).execute();
        await em.save(E.Stamp, { id: row.id, title: "changed" });
        await em.update(E.Stamp, { title: "b" }, { title: "changed" });
        await em.updateMany(E.Stamp, { title: "changed" }, { where: { title: "c" } });
        for (const stamp of await em.find(E.Stamp)) {
          expect([stamp.title, stamp.made, stamp.changed]).toEqual([stamp.title, midnight, midnight]);
        }
        const days = [...(await stored("dcs_stamp", "made")), ...(await stored("dcs_stamp", "changed"))];
        expect(days.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value!))).toBe(true);
      });

      it("a write buffer", async () => {
        const buf = em.buffer();
        buf.save(E.Event, { title: "a", day: day(1) });
        await buf.flush();
        expect(await stored("dcs_event")).toEqual([text(1)]);
        const event = await buf.findOne(E.Event, { where: { title: "a" } });
        event.day = day(2);
        expect(await buf.flush()).toMatchObject({ updates: 1 });
        expect(await stored("dcs_event")).toEqual([text(2)]);
        const [read] = await em.buffer().find(E.Event, { where: { day: day(2) } });
        expect(read.title).toBe("a");
      });
    });

    describe("conditions compare by the day", () => {
      beforeEach(seed);

      it.each<[string, () => any, string[]]>([
        ["a value", () => day(2), ["e2"]],
        ["a list", () => ({ in: [day(1), day(3)] }), ["e1", "e3"]],
        ["between", () => ({ between: [day(1), day(2)] }), ["e1", "e2"]],
        ["gte", () => ({ gte: day(2) }), ["e2", "e3"]],
        ["gt", () => ({ gt: day(2) }), ["e3"]],
        ["lt", () => ({ lt: day(2) }), ["e1"]],
        ["ne", () => ({ ne: day(2) }), ["e1", "e3"]],
        ["text", () => text(2), ["e2"]],
      ])("find() with %s", async (_name, where, expected) => {
        expect(titles(await em.find(E.Event, { where: { day: where() } }))).toEqual(expected);
        expect(titles(await em.createQueryBuilder(E.Event, "e").where({ day: where() }).getMany())).toEqual(expected);
      });

      it("the query builder", async () => {
        const e = qAlias(E.Event, "e") as any;
        const many = (build: (qb: any) => any) => build(em.createQueryBuilder(e)).getMany().then(titles);
        expect(await many((qb) => qb.where("day", day(2)))).toEqual(["e2"]);
        expect(await many((qb) => qb.where("day", ">=", day(2)))).toEqual(["e2", "e3"]);
        expect(await many((qb) => qb.whereIn("day", [day(1), day(2)]))).toEqual(["e1", "e2"]);
        expect(await many((qb) => qb.whereBetween("day", day(2), day(3)))).toEqual(["e2", "e3"]);
        expect(await many((qb) => qb.whereNotIn("day", [day(1), day(2)]))).toEqual(["e3"]);
        expect(await many((qb) => qb.andWhereGroup((group: any) => group.where("day", day(2)).whereIn("day", [day(2)]))))
          .toEqual(["e2"]);
        expect(await many((qb) => qb.where(e.day.eq(day(2))))).toEqual(["e2"]);
        expect(await many((qb) => qb.where(e.day.eq(day(2)).or(e.day.eq(day(3)))))).toEqual(["e2", "e3"]);
        expect(await many((qb) => qb.where(Expressions.tuple(e.title, e.day).in([["e1", day(1)], ["e2", day(1)]]))))
          .toEqual(["e1"]);
        expect(await many((qb) => qb.where(e.day.gte(day(2))))).toEqual(["e2", "e3"]);
        expect(await many((qb) => qb.where(e.day.lt(day(2))))).toEqual(["e1"]);
        expect(await many((qb) => qb.where(e.day.in([day(1), day(3)])))).toEqual(["e1", "e3"]);
        expect(await many((qb) => qb.where(e.day.between(day(1), day(2))))).toEqual(["e1", "e2"]);
      });

      it("a joined table and an aggregate", async () => {
        const joined = async (on: (join: any) => any) =>
          titles(await em.createQueryBuilder(E.Event, "a")
            .innerJoin(E.Event, "b", (join: any) => on(join.on("a.id", "=", "b.id"))).getMany());
        expect(await joined((join) => join.onVal("b.day", "=", day(2)))).toEqual(["e2"]);
        expect(await joined((join) => join.onIn("b.day", [day(1), day(2)]))).toEqual(["e1", "e2"]);
        expect(await joined((join) => join.onValBetween("b.day", day(2), day(3)))).toEqual(["e2", "e3"]);
        const e = qAlias(E.Event, "e") as any;
        const last = await em.createQueryBuilder(e)
          .select(["title"]).groupBy(["title"]).having(e.day.max().eq(day(3))).getRawMany();
        expect(titles(last)).toEqual(["e3"]);
      });

      it("counts, criteria and raw batches", async () => {
        expect(await em.count(E.Event, { day: day(2) })).toBe(1);
        expect(await em.exists(E.Event, { day: day(2) })).toBe(true);
        const batches: any[] = [];
        for await (const batch of em.pipe(E.Event, { where: { day: { gte: day(2) } } }).raw()) batches.push(...batch);
        expect(titles(batches)).toEqual(["e2", "e3"]);
        expect((await em.delete(E.Event, { day: day(2) })).affected).toBe(1);
        expect((await em.update(E.Event, { day: day(3) }, { title: "x" })).affected).toBe(1);
        expect(titles(await em.find(E.Event))).toEqual(["e1", "x"]);
      });

      it("pages by a date column", async () => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page: any = await em.findWithCursor(E.Event, { take: 1, orderBy: "day", cursor });
          seen.push(...titles(page.data));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(["e1", "e2", "e3"]);
      });
    });

    describe("keys", () => {
      it("a date primary key", async () => {
        await em.save(E.Holiday, { day: day(1), title: "a" });
        await em.save(E.Holiday, { day: day(1), title: "b" });
        await em.saveMany(E.Holiday, [{ day: day(1), title: "c" }, { day: day(2), title: "d" }]);
        expect(await stored("dcs_holiday")).toEqual([text(1), text(2)]);
        expect((await em.findByPK(E.Holiday, day(1))).title).toBe("c");
        expect(titles(await em.findByPKs(E.Holiday, [day(1), day(2)]))).toEqual(["c", "d"]);
        expect((await em.delete(E.Holiday, { day: day(2) })).affected).toBe(1);

        const buf = em.buffer();
        const holiday = await buf.findOne(E.Holiday, { where: { day: day(1) } });
        holiday.title = "buffer";
        await buf.flush();
        expect(titles(await em.find(E.Holiday))).toEqual(["buffer"]);
        buf.remove(holiday);
        await buf.flush();
        expect(await em.count(E.Holiday)).toBe(0);
      });

      it("a key over two columns", async () => {
        await em.save(E.Slot, { room: 1, day: day(1), title: "a" });
        await em.save(E.Slot, { room: 1, day: day(1), title: "b" });
        await em.saveMany(E.Slot, [{ room: 1, day: day(2), title: "c" }, { room: 1, day: day(1), title: "d" }]);
        expect(await stored("dcs_slot")).toEqual([text(1), text(2)]);
        expect(titles(await em.find(E.Slot))).toEqual(["c", "d"]);
        expect((await em.findByPK(E.Slot, { room: 1, day: day(2) })).title).toBe("c");
      });

      it("a foreign key to a date", async () => {
        const holiday = await em.save(E.Holiday, { day: day(1), title: "a", shifts: [{ worker: "cascade" }] });
        await em.save(E.Shift, { worker: "object", holiday });
        await em.save(E.Shift, { worker: "key", holidayId: day(1) });
        await em.saveMany(E.Shift, [{ worker: "many", holiday }, { worker: "many", holiday }]);
        expect(await stored("dcs_shift", "holiday_day")).toEqual(Array(5).fill(text(1)));

        const shifts = await em.find(E.Shift, { relations: ["holiday"] });
        expect(shifts.map((shift: any) => shift.holiday?.title)).toEqual(Array(5).fill("a"));
        const [read] = await em.find(E.Holiday, { relations: ["shifts"] });
        expect(read.shifts).toHaveLength(5);
        expect(await em.find(E.Shift, { where: { holiday: { is: { day: day(1) } } } })).toHaveLength(5);
        expect(await em.find(E.Shift, { where: { holidayId: day(1) } })).toHaveLength(5);
        expect(await em.pipe(E.Shift, { where: { holidayId: day(1) } }).count()).toBe(5);
        await em.save(E.Holiday, { day: day(2), title: "b" });
        await em.update(E.Shift, { worker: "many" }, { holidayId: day(2) });
        expect(await stored("dcs_shift", "holiday_day")).toEqual([1, 1, 1, 2, 2].map(text));
        await em.update(E.Shift, { worker: "many" }, { holidayId: day(1) });

        const buf = em.buffer();
        const again = await buf.findOne(E.Holiday, { where: { day: day(1) } });
        expect(await again.shifts).toHaveLength(5);
        const shift = await buf.findOne(E.Shift, { where: { worker: "key" } });
        expect((await shift.holiday).title).toBe("a");
      });
    });
  });
}
