/**
 * The keys the relation loaders match rows by: one string for a key in
 * whichever form it comes. relation-key-types.test.ts reads relations by
 * them on real servers.
 */
import "reflect-metadata";
import type { ColumnOption } from "../../src/decorators/Column";
import type { ColumnMetadata } from "../../src/scanner/ColumnScanner";
import { relationKeyOf, storedKeyValue } from "../../src/core/relationKeys";

const column = (options: ColumnOption, more: Partial<ColumnMetadata> = {}): ColumnMetadata =>
  ({ target: class {}, name: "id", propertyKey: "id", options, type: undefined, ...more }) as ColumnMetadata;

describe("relationKeyOf / storedKeyValue", () => {
  it.each<[string, ColumnOption, unknown, unknown]>([
    ["a bigint as a number", { type: "bigint" }, 7, "7"],
    ["a bigint as a BigInt", { type: "bigint", bigintMode: "bigint" }, 7n, "7"],
    ["a bigint as a string", { type: "bigint", bigintMode: "string" }, "9007199254740993", 9007199254740993n],
    ["a decimal as a number", { type: "decimal", scale: 2 }, 7, "7.00"],
    ["a decimal with a fraction", { type: "decimal", scale: 2 }, 7.5, "7.50"],
    ["decimals of different scales", { type: "decimal", decimalMode: "string" }, "10", "10.00"],
    ["a decimal a number cannot hold", { type: "decimal", decimalMode: "string" }, "0.12345678901234567890", "0.1234567890123456789"],
    ["an int that a bigint column references", { type: "int" }, 7, "7"],
    ["a date", { type: "datetime" }, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z")],
    ["a date SQLite holds as text", { type: "datetime" }, new Date("2026-01-02T03:04:05Z"), "2026-01-02T03:04:05.000Z"],
    ["a boolean", { type: "boolean" }, true, 1],
    ["a number written to a text column", { type: "varchar" }, 7, "7"],
    ["bytes", { type: "blob" }, Buffer.from("ab"), Buffer.from("ab")],
  ])("matches %s with what a driver gives", (_name, options, held, given) => {
    const columns = [column(options)];
    expect(relationKeyOf([held], columns)).toBe(relationKeyOf([given], columns));
  });

  it("tells keys apart that only look alike", () => {
    const text = [column({ type: "varchar", length: 10 })];
    expect(relationKeyOf(["01"], text)).not.toBe(relationKeyOf(["1"], text));
    expect(relationKeyOf(["1.0"], text)).not.toBe(relationKeyOf(["1"], text));
    const decimal = [column({ type: "decimal", scale: 0 })];
    expect(relationKeyOf([10], decimal)).not.toBe(relationKeyOf([1], decimal));
    const pair = [...text, ...text];
    expect(relationKeyOf(["a", "b,c"], pair)).not.toBe(relationKeyOf(["a,b", "c"], pair));
  });

  it("has no key when a part is missing", () => {
    const columns = [column({ type: "int" }), column({ type: "int" })];
    expect(relationKeyOf([1, null], columns)).toBeUndefined();
    expect(relationKeyOf([undefined, 1], columns)).toBeUndefined();
  });

  it("matches what a transformer writes with what a driver gives", () => {
    const transformer = { from: (raw: unknown) => `U-${raw}`, to: (id: any) => Number(id.slice(2)) };
    const id = column({ type: "int" }, { transformer });
    expect(storedKeyValue(id, "U-7")).toBe(7);
    expect(relationKeyOf([storedKeyValue(id, "U-7")], [id])).toBe(relationKeyOf(["7"], [id]));
    expect(storedKeyValue(id, null)).toBeNull();
    expect(storedKeyValue(column({ type: "int" }), 7)).toBe(7);
  });
});
