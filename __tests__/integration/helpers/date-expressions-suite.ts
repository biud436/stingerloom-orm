/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Date arithmetic of the query builder: a shifted date compares with the dates
 * the ORM stored, a month ends where the calendar says, and `dateDiff()` counts
 * whole units. Every database answers alike.
 */
import "reflect-metadata";
import { Column, Entity, Expressions as exp, PrimaryColumn, qAlias } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function defineDateExpressionsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: date arithmetic in an expression`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let Booking: any;
    let b: any;
    let nextId = 1;

    /** Store one row and say whether the condition finds it. */
    const holds = async (row: any, condition: any) => {
      const id = await add(row);
      return (await em.createQueryBuilder(Booking, "b").where(condition).andWhere(b.id.eq(id)).getMany()).length === 1;
    };
    /** The number an expression gives for one row. */
    const number = async (row: any, expression: any) => {
      const id = await add(row);
      const rows = await em.createQueryBuilder(Booking, "b").select([expression.as("v")]).where(b.id.eq(id)).getRawMany();
      return Number(rows[0].v);
    };
    const add = async (row: any) => {
      const id = nextId++;
      const start = new Date(2027, 0, 10, 12, 0, 0, 250);
      await em.insertMany(Booking, [{ id, start, end: start, day: start, due: start, ...row }]);
      return id;
    };

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "dex_booking" })
        class DateBooking {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ name: "start_at", type: "datetime", precision: 3 }) start!: Date;
          @Column({ name: "end_at", type: "datetime", precision: 3 }) end!: Date;
          @Column({ name: "day_on", type: "date" }) day!: Date;
          @Column({ name: "due_on", type: "date" }) due!: Date;
        }
        Booking = DateBooking;
        return { entities: [DateBooking] };
      });
      em = conn.em;
      b = qAlias(Booking, "b");
    });

    afterAll(async () => {
      await dropTestTable("dex_booking");
      await conn.cleanup();
    });

    it("a shifted date compares with a stored one", async () => {
      const start = new Date(2027, 0, 10, 12, 0, 0, 250);
      expect(await holds({ start, end: new Date(start.getTime() + HOUR) }, b.end.eq(b.start.addHours(1)))).toBe(true);
      expect(await holds({ start, end: new Date(start.getTime() + HOUR) }, b.end.gt(b.start.addHours(2)))).toBe(false);
      expect(await holds({ start, end: new Date(start.getTime() + 1_000) }, b.end.gt(b.start.addMinutes(0)))).toBe(true);
      expect(await holds({ start }, b.start.addDays(-1).addHours(24).eq(b.start))).toBe(true);
      expect(await holds({ start }, b.start.addSeconds(30).lte(new Date(start.getTime() + 30_000)))).toBe(true);
    });

    it("a shifted day compares with a stored day", async () => {
      const row = { day: new Date(2027, 1, 27), due: new Date(2027, 2, 1) };
      expect(await holds(row, b.due.eq(b.day.addDays(2)))).toBe(true);
      expect(await holds(row, b.due.gt(b.day.addDays(2)))).toBe(false);
      expect(await holds({ day: new Date(2027, 0, 31), due: new Date(2027, 1, 28) }, b.due.eq(b.day.addMonths(1)))).toBe(true);
    });

    it("a shift by months stops at the end of a shorter month", async () => {
      const shifts: Array<[Date, any, Date]> = [
        [new Date(2027, 0, 31, 12), b.start.addMonths(1), new Date(2027, 1, 28, 12)],
        [new Date(2027, 2, 31, 12), b.start.addMonths(-1), new Date(2027, 1, 28, 12)],
        [new Date(2028, 1, 29, 12), b.start.addYears(1), new Date(2029, 1, 28, 12)],
        [new Date(2027, 0, 30, 12), b.start.addMonths(13), new Date(2028, 1, 29, 12)],
        [new Date(2027, 0, 31, 12), b.start.addMonths(1).addMonths(1), new Date(2027, 2, 28, 12)],
        [new Date(2027, 0, 31, 12), b.start.addDays(-1).addMonths(1).addDays(1), new Date(2027, 2, 1, 12)],
        [new Date(2027, 0, 15, 12), b.start.addMonths(1), new Date(2027, 1, 15, 12)],
      ];
      for (const [start, shifted, end] of shifts) {
        expect([start, await holds({ start, end }, b.end.eq(shifted))]).toEqual([start, true]);
      }
    });

    it("a fraction of a unit is not rounded", async () => {
      const start = new Date(2027, 0, 10, 12);
      expect(await holds({ start, end: new Date(start.getTime() + 90 * MINUTE) }, b.end.eq(b.start.addHours(1.5)))).toBe(true);
      expect(await holds({ start, end: new Date(start.getTime() - 12 * HOUR) }, b.end.eq(b.start.addDays(-0.5)))).toBe(true);
    });

    it("currentTimestamp() and currentDate() compare with stored dates", async () => {
      // The clock of a database server may differ from this one by some time.
      const now = Date.now();
      const near = label === "SQLite" ? 2_000 : 10 * MINUTE;
      expect(await holds({ end: new Date(now - near) }, b.end.lt(exp.currentTimestamp()))).toBe(true);
      expect(await holds({ end: new Date(now + near) }, b.end.gt(exp.currentTimestamp()))).toBe(true);
      expect(await holds({ end: new Date(now + near) }, b.end.lt(exp.currentTimestamp().addHours(1)))).toBe(true);
      if (label === "SQLite") {
        expect(await holds({ day: new Date() }, b.day.eq(exp.currentDate()))).toBe(true);
      }
    });

    it("dateTrunc() takes a plain date", async () => {
      const start = new Date(2027, 0, 10, 12);
      expect(await holds({ start }, b.start.gt(exp.dateTrunc(start, "day")))).toBe(true);
      expect(await holds({ start }, b.start.lt(exp.dateTrunc(new Date(2027, 0, 12, 12), "day")))).toBe(true);
    });

    it("dateDiff() counts whole units", async () => {
      const start = new Date(2027, 0, 10, 12);
      const after = (ms: number) => ({ start, end: new Date(start.getTime() + ms) });
      expect(await number(after(40 * HOUR), exp.dateDiff(b.end, b.start, "day"))).toBe(1);
      expect(await number(after(40 * HOUR), exp.dateDiff(b.start, b.end, "day"))).toBe(-1);
      expect(await number(after(59 * MINUTE), exp.dateDiff(b.end, b.start, "hour"))).toBe(0);
      expect(await number(after(119_000), exp.dateDiff(b.end, b.start, "minute"))).toBe(1);
      expect(await number(after(119_000), exp.dateDiff(b.end, b.start, "second"))).toBe(119);
      expect(await number(after(3 * DAY), exp.dateDiff(b.end, start, "day"))).toBe(3);
    });

    it("dateDiff() is exact where the units fit", async () => {
      const rows = Array.from({ length: 60 }, (_, i) => {
        const start = new Date(Date.UTC(2026, 11, 1) + i * 7_919_000);
        return { id: nextId++, start, end: new Date(start.getTime() + (i + 1) * MINUTE), day: start, due: start };
      });
      await em.insertMany(Booking, rows);
      const found = await em
        .createQueryBuilder(Booking, "b")
        .select([b.id.as("id"), exp.dateDiff(b.end, b.start, "minute").as("v")])
        .where(b.id.gte(rows[0].id))
        .getRawMany();
      const minutes = new Map(found.map((row: any) => [Number(row.id), Number(row.v)]));
      expect(rows.map((row) => minutes.get(row.id))).toEqual(rows.map((_, i) => i + 1));
    });

    it("dateDiff() counts calendar months and years", async () => {
      const between = async (from: Date, to: Date) => [
        await number({ start: from, end: to }, exp.dateDiff(b.end, b.start, "month")),
        await number({ start: from, end: to }, exp.dateDiff(b.end, b.start, "year")),
      ];
      // Noon, so that SQLite, which counts in UTC, sees the same days.
      const noon = (year: number, month: number, day: number, hour = 12) => new Date(year, month, day, hour);
      expect(await between(noon(2027, 1, 1), noon(2027, 2, 1))).toEqual([1, 0]);
      expect(await between(noon(2027, 0, 1), noon(2028, 0, 1))).toEqual([12, 1]);
      expect(await between(noon(2027, 0, 1), noon(2027, 11, 31))).toEqual([11, 0]);
      expect(await between(noon(2027, 0, 10), noon(2027, 1, 10, 11))).toEqual([0, 0]);
      expect(await between(noon(2028, 0, 1), noon(2027, 0, 1))).toEqual([-12, -1]);
    });

    it("dateDiff() takes date columns", async () => {
      const row = { day: new Date(2027, 1, 27), due: new Date(2027, 2, 2) };
      expect(await number(row, exp.dateDiff(b.due, b.day, "day"))).toBe(3);
      expect(await number(row, exp.dateDiff(b.due, b.day, "hour"))).toBe(72);
      expect(await number({ day: new Date(2027, 0, 1), due: new Date(2027, 2, 2) }, exp.dateDiff(b.due, b.day, "month"))).toBe(2);
    });
  });
}
