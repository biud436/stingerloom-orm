import { sanitizeSqliteBindValues } from "../../src/dialects/sqlite/SqliteBindValues";
import { CalendarDay, dateColumnValue } from "../../src/utils/CalendarDay";

describe("the value of a date column", () => {
  it("is the local day of a Date", () => {
    for (const hours of [0, 9, 23]) {
      const value = dateColumnValue("date", new Date(2027, 0, 1, hours, 59, 59, 999));
      expect(sanitizeSqliteBindValues([value])).toEqual(["2027-01-01"]);
    }
    expect(new CalendarDay(2027, 11, 31).toDayString()).toBe("2027-12-31");
    const early = new Date(2027, 0, 1);
    early.setFullYear(987);
    expect((dateColumnValue("date", early) as CalendarDay).toDayString()).toBe("0987-01-01");
  });

  it("stays a Date for the drivers that have a DATE type", () => {
    const moment = new Date(2027, 0, 1, 9);
    const value = dateColumnValue("date", moment) as Date;
    expect(value).toBeInstanceOf(Date);
    expect(value.getTime()).toBe(moment.getTime());
    expect(Object.prototype.toString.call(value)).toBe("[object Date]");
  });

  it("leaves other values and other columns as they are", () => {
    const moment = new Date(2027, 0, 1, 9);
    expect(dateColumnValue("date", "2027-01-01")).toBe("2027-01-01");
    expect(dateColumnValue("date", null)).toBeNull();
    expect(dateColumnValue("datetime", moment)).toBe(moment);
    expect(sanitizeSqliteBindValues([moment])).toEqual([moment.toISOString()]);
  });

  it("refuses an invalid date, as an instant is refused", () => {
    const invalid = dateColumnValue("date", new Date(NaN));
    expect(() => sanitizeSqliteBindValues([invalid])).toThrow(RangeError);
  });
});
