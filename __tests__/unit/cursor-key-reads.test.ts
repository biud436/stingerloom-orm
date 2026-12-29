/**
 * How a keyset page reads the keys its next cursor is made of: through an
 * expression of their own when the value the driver returns would not find
 * the row again.
 */
import {
  buildKeysetPredicate,
  cursorKeyOf,
  encodeNextCursor,
  keyReadColumns,
  planKeyReads,
  withoutKeyReads,
  type KeysetPlan,
} from "../../src/core/entity-manager/CursorKeyset";
import { keyExpressionFor } from "../../src/core/entity-manager/CursorKeyReads";
import { decodeCursorKey, encodeCursorKey } from "../../src/core/CursorPagination";

const wrap = (n: string) => `\`${n}\``;

function plan(overrides: Partial<KeysetPlan>): KeysetPlan {
  return {
    orderColumn: "at",
    pkColumns: ["id"],
    isPkOrder: false,
    direction: "ASC",
    pageSize: 2,
    cursor: null,
    ...overrides,
  };
}

describe("keyExpressionFor", () => {
  const select = (dialect: string | undefined, ...types: string[]) =>
    keyExpressionFor(dialect, types)?.select("c");

  it("reads dates as the database's text on MySQL and PostgreSQL", () => {
    for (const type of ["date", "datetime", "timestamp", "timestamptz"]) {
      expect(select("mysql", type)).toBe("CAST(c AS CHAR)");
      expect(select("postgres", type)).toBe("CAST(c AS text)");
    }
  });

  it("reads a MySQL ENUM and FLOAT as numbers", () => {
    expect(keyExpressionFor("mysql", ["enum"])).toMatchObject({ numeric: true });
    expect(select("mysql", "enum")).toBe("(c + 0)");
    expect(select("mysql", "float")).toBe("(c + 0)");
    expect(select("mysql", "float", "float")).toBe("(c + 0)");
  });

  it("leaves a MySQL ENUM of several tables alone: their UNION is a VARCHAR", () => {
    expect(select("mysql", "enum", "enum")).toBeUndefined();
  });

  it("reads PostgreSQL floats, and columns nothing declares, as text", () => {
    expect(select("postgres", "float")).toBe("CAST(c AS text)");
    expect(select("postgres", "double")).toBe("CAST(c AS text)");
    expect(select("postgres")).toBe("CAST(c AS text)");
  });

  it("uses the driver's value of every other type", () => {
    for (const type of ["int", "bigint", "decimal", "varchar", "uuid", "boolean"]) {
      expect(select("mysql", type)).toBeUndefined();
      expect(select("postgres", type)).toBeUndefined();
    }
    expect(select("postgres", "enum")).toBeUndefined();
    expect(select("mysql", "double")).toBeUndefined();
    expect(select("sqlite", "datetime")).toBeUndefined();
    expect(select(undefined, "datetime")).toBeUndefined();
  });
});

describe("KeysetPlan.reads", () => {
  const types: Record<string, string> = { at: "datetime", size: "enum", id: "int" };
  const readsOf = (...columns: string[]) =>
    planKeyReads(columns, (column) => keyExpressionFor("mysql", [types[column]]));

  it("selects each key that needs it once, under a name of its own", () => {
    const reads = readsOf("at", "id", "size", "at");

    expect(keyReadColumns({ reads }, wrap, wrap)).toEqual([
      "CAST(`at` AS CHAR) AS `__cursor_key_0`",
      "(`size` + 0) AS `__cursor_key_1`",
    ]);
    expect(readsOf("id")).toBeUndefined();
    expect(keyReadColumns({}, wrap, wrap)).toEqual([]);
  });

  it("makes the cursor of these values, not of the row's own", () => {
    const keyed = plan({ pkColumns: ["size", "id"], reads: readsOf("at", "size", "id") });
    const row = {
      id: 7,
      at: new Date("2026-01-01T00:00:00.123Z"),
      size: "small",
      __cursor_key_0: "2026-01-01 09:00:00.123456",
      // A driver that returns text for every column.
      __cursor_key_1: "1",
    };

    expect(cursorKeyOf(keyed, row)).toEqual({
      order: "2026-01-01 09:00:00.123456",
      pk: [1, 7],
      subKey: undefined,
    });

    const cursor = decodeCursorKey(encodeNextCursor(keyed, row));
    const predicate = buildKeysetPredicate({ ...keyed, cursor }, wrap)!;
    // The columns stay bare, so an index on them still serves the page.
    expect(predicate.sql.replace(/\s+/g, " ")).toBe(
      "(`at` > ? OR (`at` = ? AND (`size` > ? OR (`size` = ? AND `id` > ?))) OR `at` IS NULL)",
    );
    expect(predicate.values).toEqual([
      "2026-01-01 09:00:00.123456", "2026-01-01 09:00:00.123456", 1, 1, 7,
    ]);
  });

  it("keeps a NULL order value in the NULL region", () => {
    const keyed = plan({ reads: readsOf("size") , orderColumn: "size" });

    expect(cursorKeyOf(keyed, { id: 1, size: null, __cursor_key_0: null }).order).toBeNull();
  });

  it("takes the values out of the rows without touching the rows it was given", () => {
    const reads = readsOf("at", "size");
    const rows = [{ id: 1, __cursor_key_0: "x", __cursor_key_1: 1 }];

    expect(withoutKeyReads({ reads }, rows)).toEqual([{ id: 1 }]);
    expect(Object.keys(rows[0])).toHaveLength(3);
    expect(withoutKeyReads({}, rows)).toBe(rows);
  });
});

describe("cursor encoding", () => {
  it("brings a binary key back as a Buffer", () => {
    const pk = Buffer.from([0x01, 0xff, 0x80]);

    expect(decodeCursorKey(encodeCursorKey(1, pk))!.pk).toEqual(pk);
    expect(decodeCursorKey(encodeCursorKey(pk, [pk, 2]))).toMatchObject({ order: pk, pk: [pk, 2] });
  });
});
