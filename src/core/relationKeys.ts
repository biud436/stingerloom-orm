import type { ColumnMetadata } from "../scanner/ColumnScanner";
import { isSqlFragment } from "../utils/sqlTag";
import { columnMetadataRead, hasCustomRead } from "./ColumnReadTransform";
import { ColumnTypeRegistry } from "./ColumnTypeRegistry";
import { defaultTemporalColumnRead, isTemporalColumnType } from "./TemporalColumnTransformer";

/** A key in the one form its values are compared in. */
export type RelationKey = string | number;

/** The column types whose values come as a number, a string or a `BigInt`. */
const NUMERIC_TYPES = new Set(["int", "number", "float", "double", "bigint", "decimal"]);

/**
 * The key a relation loader matches a parent and a related row by.
 *
 * `values` are the values `columns` hold in the database: what a driver
 * gives, or an entity's value after {@link storedKeyValue}. They come in
 * several forms all the same: a bigint as a number, a string or a `BigInt`,
 * a decimal as `7` or `"7.00"`, a date as text on SQLite. Every form gives
 * the same key.
 *
 * Undefined when a part is null or undefined: such a key matches no row, as
 * a NULL in a foreign key column matches none.
 */
export function relationKeyOf(
  values: readonly unknown[],
  columns: readonly ColumnMetadata[],
): RelationKey | undefined {
  if (columns.length === 1) return keyPart(values[0], columns[0]);
  const parts: RelationKey[] = [];
  for (let i = 0; i < columns.length; i++) {
    const part = keyPart(values[i], columns[i]);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return JSON.stringify(parts);
}

/**
 * An entity's value of a key column as the database holds it: what the
 * transformer of the column, or of its custom type, writes. Without one it
 * is the value itself.
 */
export function storedKeyValue(column: ColumnMetadata, value: unknown): unknown {
  if (value === undefined || value === null) return value;
  const to = writeTransformer(column);
  return to ? to(value) : value;
}

/**
 * The reverse of {@link storedKeyValue}: a key as the database holds it, for
 * a property or where operand of `column`, which a statement converts again.
 * Only a column with both directions converts it. The conversions a column
 * type brings on reads take no part, since writes do not undo them.
 */
export function carriedKeyValue(
  Entity: { name: string },
  column: ColumnMetadata,
  stored: unknown,
): unknown {
  if (stored === undefined || stored === null || isSqlFragment(stored)) return stored;
  if (!writeTransformer(column) || !hasCustomRead(column)) return stored;
  return columnMetadataRead(column, Entity.name)!(stored);
}

/**
 * {@link carriedKeyValue} for the column `field` names among `columns`, by
 * property or by database name. A field that is no column, such as an
 * undeclared `${relation}Id`, carries the key as the database holds it.
 */
export function carriedKey(
  Entity: { name: string },
  columns: readonly ColumnMetadata[] | undefined,
  field: string,
  stored: unknown,
): unknown {
  const column =
    columns?.find((col) => col.propertyKey === field) ?? columns?.find((col) => col.name === field);
  return column ? carriedKeyValue(Entity, column, stored) : stored;
}

function writeTransformer(column: ColumnMetadata): ((value: any) => unknown) | undefined {
  if (column.transformer?.to) return column.transformer.to;
  const type = column.options?.type;
  return type ? ColumnTypeRegistry.getInstance().getTransformer(type)?.to : undefined;
}

function keyPart(stored: unknown, column: ColumnMetadata): RelationKey | undefined {
  if (stored === undefined || stored === null) return undefined;
  const type = column.options?.type ?? "";
  if (NUMERIC_TYPES.has(type)) {
    return typeof stored === "number" ? stored : numericKey(String(stored));
  }
  if (typeof stored === "string" && !isTemporalColumnType(type)) return stored;
  // MySQL and SQLite hold a boolean as 0 or 1.
  if (type === "boolean") return Number(stored);
  const value = isTemporalColumnType(type) ? defaultTemporalColumnRead(stored) : stored;
  if (value instanceof Date) return value.getTime();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The number `text` stands for, or its digits when a number cannot hold them. */
function numericKey(text: string): RelationKey {
  const digits = text.includes(".") ? text.replace(/\.?0+$/, "") : text;
  const value = Number(digits);
  return String(value) === digits ? value : digits;
}
