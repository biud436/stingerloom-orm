import { ColumnMetadata } from "../../scanner";
import { InvalidQueryError } from "../../errors/InvalidQueryError";
import sql, { type RawValue, Sql, join, raw } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";

/** How a key column reads in a message: its property name. */
type PropKey = (col: ColumnMetadata) => string;

/**
 * A composite-key argument needs an object that gives every key column a
 * value. The object is used as a where clause, so the resolver skips a
 * column set to `undefined`. The call then matches rows with any value in
 * that column, or any row at all when the whole key is missing. `null` stays
 * legal and matches IS NULL.
 *
 * A key column counts as given under either spelling, because the where
 * resolver falls back to the raw key: an entity whose `tenantKey` property
 * maps to a `tenant_key` column accepts `{ tenant_key: "t1", user_id: 1 }`
 * the same way `where` does.
 *
 * @param effect What a missing column would do, for the message
 *   ("the lookup would match rows", "the delete would remove rows").
 */
export function assertCompositeKey(
  method: string,
  entityName: string,
  pkColumns: ColumnMetadata[],
  propKey: PropKey,
  id: unknown,
  effect: string,
  index?: number,
): void {
  const props = pkColumns.map(propKey);
  const at = index === undefined ? "" : ` at index ${index}`;

  if (id === null || typeof id !== "object") {
    throw new InvalidQueryError(
      `${method}() received ${id === null ? "null" : typeof id}${at} as the primary key of "${entityName}", which has a composite key (${props.join(", ")}).`,
      `Pass an object with every key column, e.g. { ${props.map((p) => `${p}: ...`).join(", ")} }.`,
    );
  }

  const key = id as Record<string, unknown>;
  const missing = props.filter(
    (prop, i) => key[prop] === undefined && key[pkColumns[i].name] === undefined,
  );
  if (missing.length > 0) {
    throw new InvalidQueryError(
      `${method}() received no value for primary key column${missing.length > 1 ? "s" : ""} ${missing.map((p) => `"${p}"`).join(", ")}${at} of "${entityName}".`,
      `An undefined key column drops its condition, so ${effect} with any value there. Pass every key column (null matches IS NULL).`,
    );
  }
}

/**
 * The key columns of a composite-key object, by property name — read under
 * either spelling, as {@link assertCompositeKey} accepts them. Every other
 * property is left out, so a loaded entity passes as its own key.
 */
export function pickCompositeKey(
  pkColumns: ColumnMetadata[],
  propKey: PropKey,
  id: Record<string, unknown>,
): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const col of pkColumns) {
    const prop = propKey(col);
    key[prop] = id[prop] !== undefined ? id[prop] : id[col.name];
  }
  return key;
}

/**
 * One string for the values of a key over several columns, so equal keys
 * meet in a Set or a Map. Undefined when a part is null or undefined: such a
 * key matches no row, as a NULL in a foreign key column matches none.
 *
 * Each part is rendered as the database driver gives it back, so a key read
 * from one row and the same key read from another produce the same string:
 * a bigint keeps its digits, a Date its instant, a Buffer its bytes.
 */
export function compositeKeyOf(values: readonly unknown[]): string | undefined {
  const parts: unknown[] = [];
  for (const value of values) {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "bigint") parts.push(`${value}n`);
    else if (value instanceof Date) parts.push(`d${value.getTime()}`);
    else if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) parts.push(`b${value.toString("hex")}`);
    else parts.push(value);
  }
  return JSON.stringify(parts);
}

/**
 * The rows whose `columns` (wrapped) hold one of `keys`: `column IN (...)`
 * for a single column, `(c1 = ? AND c2 = ?) OR ...` for several.
 */
export function keyIn(columns: readonly string[], keys: readonly (readonly unknown[])[]): Sql {
  if (columns.length === 1) return Conditions.in(columns[0], keys.map((key) => key[0]));
  if (keys.length === 0) return sql`1 = 0`;
  const branches = keys.map(
    (key) => sql`(${join(columns.map((column, i) => sql`${raw(column)} = ${key[i] as RawValue}`), " AND ")})`,
  );
  return sql`(${join(branches, " OR ")})`;
}

/** Criteria as JSON text, for a message, a log or a Set: a `BigInt`, which JSON has no form for, as `7n`. */
export function renderCriteria(criteria: unknown): string {
  return JSON.stringify(criteria, (_key, value) => (typeof value === "bigint" ? `${value}n` : value));
}

/**
 * A non-null value of a key column as a string that is equal for the same
 * key: a Date by its instant, a Buffer by its bytes, anything else by its
 * string.
 */
export function renderKeyValue(value: unknown): string {
  if (value instanceof Date) return `d${value.getTime()}`;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return `b${value.toString("hex")}`;
  return `s${String(value)}`;
}

/**
 * Whether two non-null values of one key column are the same key. The
 * caller's number and the string a driver reads for the same bigint are, so
 * the values are compared as rendered rather than by type.
 */
export function sameKeyValue(a: unknown, b: unknown): boolean {
  return renderKeyValue(a) === renderKeyValue(b);
}

/**
 * The error for a relation whose related entity gives a join column of the
 * row's primary key another value than the primary key property does.
 */
export function sharedPrimaryKeyConflict(
  relation: string,
  column: string,
  property: string,
): InvalidQueryError {
  return new InvalidQueryError(
    `Relation "${relation}" gives the column "${column}" a value other than the primary key property "${property}" gives it.`,
    "The column is part of the primary key, and a relation cannot move a row to another key. Give the relation an entity whose key agrees.",
  );
}

/**
 * The error for two relations whose keys hold the same column and whose
 * related entities give it different values.
 */
export function sharedColumnConflict(
  relation: string,
  other: string,
  column: string,
): InvalidQueryError {
  return new InvalidQueryError(
    `Relations "${relation}" and "${other}" both hold the column "${column}", but their related entities give it different values.`,
    "A row holds one value per column, so the entities both relations point at must agree on it.",
  );
}
