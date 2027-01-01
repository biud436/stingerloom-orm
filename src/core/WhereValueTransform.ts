import type { ColumnMetadata } from "../scanner/ColumnScanner";
import { ColumnTypeRegistry } from "./ColumnTypeRegistry";
import { defaultJsonColumnWrite, isJsonColumnType } from "./JsonColumnTransformer";
import type { LockDialect } from "./LockClause";
import { dateColumnValue } from "../utils/CalendarDay";
import { columnNamed } from "./relationKeys";

/**
 * Converts a where operand from its domain value to its stored value.
 * Receives the where key (property name or DB column name).
 */
export type WhereValueTransform = (field: string, value: unknown) => unknown;

const cache = new WeakMap<object, Map<LockDialect | undefined, WhereValueTransform | null>>();

/**
 * The `transformer.to` step of an entity's columns, for where operands.
 *
 * A column written through `transformer.to` stores a different value than the
 * one the caller holds, so comparing against the raw operand asks the database
 * about a value it never stored. An explicit `@Column({ transformer })` and a
 * `ColumnTypeRegistry` custom type take part, and so does a plain string for a
 * `json` column (see {@link jsonOperand}) when the `server` is given. A
 * `date` column compares by the day.
 *
 * Returns `undefined` when no column has a write transformer, so entities
 * without one pay nothing.
 */
export function buildWhereValueTransform(
  columns: readonly ColumnMetadata[] | undefined,
  server?: LockDialect,
): WhereValueTransform | undefined {
  if (!columns) return undefined;
  let byServer = cache.get(columns);
  if (!byServer) cache.set(columns, (byServer = new Map()));
  const cached = byServer.get(server);
  if (cached !== undefined) return cached ?? undefined;

  const byField = new Map<string, (v: unknown) => unknown>();
  for (const col of columns) {
    const type = col.options?.type;
    const to =
      col.transformer?.to ??
      (type
        ? (ColumnTypeRegistry.getInstance().getTransformer(type)?.to ??
          storedOperand(type, server))
        : undefined);
    if (!to) continue;
    const fn = (v: unknown) => dateColumnValue(type, (to as (v: unknown) => unknown)(v));
    if (col.propertyKey) byField.set(col.propertyKey, fn);
    if (!byField.has(col.name)) byField.set(col.name, fn);
  }

  const result: WhereValueTransform | null =
    byField.size === 0
      ? null
      : (field, value) => {
          const to = byField.get(field);
          return to ? to(value) : value;
        };
  byServer.set(server, result);
  return result ?? undefined;
}

/** How `server` compares a column whose built-in conversion changes the value. */
function storedOperand(
  type: string,
  server: LockDialect | undefined,
): ((value: unknown) => unknown) | undefined {
  // MySQL compares a JSON column with a string as the JSON string it holds.
  if (isJsonColumnType(type) && server && server !== "mysql") return jsonOperand;
  if (type === "date") return dayOperand;
  return undefined;
}

/** A string operand in the JSON text `save()` stores for it. */
function jsonOperand(value: unknown): unknown {
  return typeof value === "string" ? defaultJsonColumnWrite(value) : value;
}

function dayOperand(value: unknown): unknown {
  return dateColumnValue("date", value);
}

/**
 * The `transformer.from` of one column, for mapping a min/max/sum/avg result
 * back to the domain value.
 */
export function findReadTransform(
  columns: readonly ColumnMetadata[] | undefined,
  field: string,
): ((v: unknown) => unknown) | undefined {
  const col = columns?.find(
    (c) => c.propertyKey === field || c.name === field,
  );
  if (!col) return undefined;
  const type = col.options?.type;
  return (col.transformer?.from ??
    (type
      ? ColumnTypeRegistry.getInstance().getTransformer(type)?.from
      : undefined)) as ((v: unknown) => unknown) | undefined;
}

const attached = new WeakMap<object, WhereValueTransform>();

/** The names of join columns that hold a `date` key and that no `@Column` declares. */
export type DayKeys = () => ReadonlySet<string>;

const attachedDayKeys = new WeakMap<object, DayKeys>();

/** {@link DayKeys} that are collected when a `Date` is first compared. */
export function lazyDayKeys(collect: DayKeys): DayKeys {
  let keys: ReadonlySet<string> | undefined;
  return () => (keys ??= collect());
}

/** `transform`, which also compares the {@link DayKeys} by the day. */
export function withDayKeys(transform: WhereValueTransform | undefined, dayKeys: DayKeys): WhereValueTransform {
  return (field, value) => {
    if (value instanceof Date && dayKeys().has(field)) return dayOperand(value);
    return transform ? transform(field, value) : value;
  };
}

/**
 * Ties an entity's where transform to its property-to-column map. Every
 * where path already carries that map to the resolver, so the transform
 * reaches find / count / aggregate / cursor / criteria writes / explain from
 * one place instead of a parameter on each call site.
 */
export function attachWhereValueTransform(
  propertyToColumn: Map<string, string>,
  columns: readonly ColumnMetadata[] | undefined,
  server?: LockDialect,
  dayKeys?: DayKeys,
): void {
  const own = buildWhereValueTransform(columns, server);
  const transform = dayKeys ? withDayKeys(own, dayKeys) : own;
  if (transform) attached.set(propertyToColumn, transform);
  if (columns) attachedColumns.set(propertyToColumn, columns);
  if (dayKeys) attachedDayKeys.set(propertyToColumn, dayKeys);
}

/** Whether `field` names a column that compares a `Date` by its day. */
export function comparesByDay(propertyToColumn: Map<string, string> | undefined, field: string): boolean {
  if (!propertyToColumn) return false;
  const column = columnNamed(attachedColumns.get(propertyToColumn), field);
  return column ? column.options?.type === "date" : (attachedDayKeys.get(propertyToColumn)?.().has(field) ?? false);
}

const attachedColumns = new WeakMap<object, readonly ColumnMetadata[]>();

/**
 * Maps a SUM / AVG / MIN / MAX result back through the column's
 * `transformer.from`, so the aggregate is in the same representation as the
 * hydrated property. COUNT is a row count and never passes through here. A
 * result `from` does not turn into a finite number is returned untouched.
 */
export function aggregateFromStored(
  propertyToColumn: Map<string, string> | undefined,
  fn: string,
  field: string,
  value: number,
): number {
  if (!propertyToColumn || fn.toUpperCase() === "COUNT") return value;
  const from = findReadTransform(attachedColumns.get(propertyToColumn), field);
  if (!from) return value;
  const mapped = from(value);
  return typeof mapped === "number" && Number.isFinite(mapped) ? mapped : value;
}

export function attachedWhereValueTransform(
  propertyToColumn: Map<string, string> | undefined,
): WhereValueTransform | undefined {
  return propertyToColumn ? attached.get(propertyToColumn) : undefined;
}
