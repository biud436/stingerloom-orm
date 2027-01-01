import "reflect-metadata";
import { resolveWhereClause } from "../../src/core/WhereResolver";
import {
  attachWhereValueTransform,
  buildWhereValueTransform,
  aggregateFromStored,
} from "../../src/core/WhereValueTransform";
import sql from "../../src/utils/sqlTag";
import { CalendarDay } from "../../src/utils/CalendarDay";
import type { ColumnMetadata } from "../../src/scanner/ColumnScanner";

class T {}
const col = (over: Partial<ColumnMetadata>): ColumnMetadata =>
  ({ target: T, name: "c", type: String, ...over }) as ColumnMetadata;

const wrapColumn = (n: string) => `"${n}"`;

describe("where value transform", () => {
  const columns = [
    col({
      propertyKey: "unitPrice",
      name: "unit_price",
      transformer: { to: (v: number) => v * 100, from: (v: number) => v / 100 },
    }),
    col({ propertyKey: "meta", name: "meta", options: { type: "json" } as any }),
  ];

  it("is undefined when no column has a write transformer", () => {
    expect(buildWhereValueTransform([columns[1]])).toBeUndefined();
    expect(buildWhereValueTransform(undefined)).toBeUndefined();
  });

  it("resolves by property name and by column name; json default takes no part", () => {
    const t = buildWhereValueTransform(columns)!;
    expect(t("unitPrice", 2)).toBe(200);
    expect(t("unit_price", 2)).toBe(200);
    expect(t("meta", "x")).toBe("x");
  });

  it("compares a plain string with a json column as the JSON text save() stores", () => {
    for (const server of ["postgres", "sqlite", "mariadb"] as const) {
      const t = buildWhereValueTransform([columns[1]], server)!;
      expect(t("meta", "x")).toBe('"x"');
      expect(t("meta", '{"a":1}')).toBe('{"a":1}');
      expect(t("meta", 5)).toBe(5);
    }
    expect(buildWhereValueTransform([columns[1]], "mysql")).toBeUndefined();
  });

  it("compares a Date with a date column by its day", () => {
    const t = buildWhereValueTransform([col({ propertyKey: "bornOn", name: "born_on", options: { type: "date" } as any })])!;
    const moment = new Date(2027, 0, 1, 15, 30);
    for (const field of ["bornOn", "born_on"]) {
      expect((t(field, moment) as CalendarDay).toDayString()).toBe("2027-01-01");
    }
    expect(t("bornOn", "2027-01-01")).toBe("2027-01-01");
    expect(t("other", moment)).toBe(moment);
    // A column's own transformer decides what it stores.
    const own = [col({ name: "day", options: { type: "date" } as any, transformer: { to: (v: Date) => v.getTime() } as any })];
    expect(buildWhereValueTransform(own)!("day", moment)).toBe(moment.getTime());
    const wrapped = [col({ name: "day", options: { type: "date" } as any, transformer: { to: (v: { at: Date }) => v.at } as any })];
    expect((buildWhereValueTransform(wrapped)!("day", { at: moment }) as CalendarDay).toDayString()).toBe("2027-01-01");
  });

  it("reaches the resolver through the attached property map", () => {
    const map = new Map([["unitPrice", "unit_price"]]);
    attachWhereValueTransform(map, columns);
    const [clause] = resolveWhereClause<any>(
      { unitPrice: { gt: 1, in: [1, 2], between: [1, 2], like: "1%" } },
      { wrapColumn, propertyToColumn: map },
    );
    expect(clause.values).toEqual([100, 100, 200, 100, 200, "1%"]);
  });

  it("leaves null, sql fragments and explicit opt-out untouched", () => {
    const map = new Map([["unitPrice", "unit_price"]]);
    attachWhereValueTransform(map, columns);
    const frag = sql`"unit_price" = ${5}`;
    const clauses = resolveWhereClause<any>(
      { AND: [{ unitPrice: null }, { unitPrice: frag }, { unitPrice: { ne: null } }] },
      { wrapColumn, propertyToColumn: map },
    );
    expect(clauses[0].values).toEqual([5]);
    const [plain] = resolveWhereClause<any>(
      { unitPrice: 3 },
      { wrapColumn, propertyToColumn: map, transformValue: (_f, v) => v },
    );
    expect(plain.values).toEqual([3]);
  });

  it("maps aggregates through from, except COUNT and non-numeric results", () => {
    const map = new Map([["unitPrice", "unit_price"]]);
    attachWhereValueTransform(map, columns);
    expect(aggregateFromStored(map, "SUM", "unitPrice", 1250)).toBe(12.5);
    expect(aggregateFromStored(map, "COUNT", "unitPrice", 3)).toBe(3);
    expect(aggregateFromStored(map, "MAX", "meta", 7)).toBe(7);
    const objMap = new Map([["m", "m"]]);
    attachWhereValueTransform(objMap, [
      col({ propertyKey: "m", name: "m", transformer: { to: (v: any) => v, from: (v: any) => ({ v }) } }),
    ]);
    expect(aggregateFromStored(objMap, "MAX", "m", 7)).toBe(7);
  });
});
