import { COLUMN_TOKEN } from "../decorators/Column";
import type { ColumnMetadata } from "../scanner/ColumnScanner";
import type { ClazzType } from "../utils/types";
import { isSqlFragment } from "../utils/sqlTag";
import { dateColumnValue } from "../utils/CalendarDay";
import { columnMetadataRead, hasCustomRead } from "./ColumnReadTransform";
import { ColumnTypeRegistry } from "./ColumnTypeRegistry";
import { rowClassOf } from "./rowClass";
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
 * is the value itself, and the day of it for a `date` column.
 */
export function storedKeyValue(column: ColumnMetadata, value: unknown): unknown {
  if (value === undefined || value === null) return value;
  const to = writeTransformer(column);
  return dateColumnValue(column.options?.type, to ? to(value) : value);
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
  const column = columnNamed(columns, field);
  return column ? carriedKeyValue(Entity, column, stored) : stored;
}

/**
 * The property a row states the single-column key of `relation` under when it
 * names no related entity: `${relation}Id`. An unrelated `@Column` may have
 * that name. The key is then under the property that declares the join column,
 * or under the configured `fkProperty`. With neither it is under the join
 * column's own name, or both names together when that is another property.
 *
 * `columns` are the ones a row of the entity holds (see {@link columnsOf}).
 */
export function relationKeyProperty(
  relation: string,
  joinColumn: string | undefined,
  columns: readonly ColumnMetadata[] | undefined,
  fkProperty?: string,
): string {
  const property = `${relation}Id`;
  const namesake = columns?.find((col) => (col.propertyKey ?? col.name) === property);
  if (!joinColumn || !namesake || namesake.name === joinColumn) return property;
  const declared = columns?.find((col) => col.name === joinColumn);
  if (declared) return declared.propertyKey ?? declared.name;
  const taken = joinColumn === relation || isOtherProperty(columns, joinColumn);
  return fkProperty ?? (taken ? `${relation}_${joinColumn}` : joinColumn);
}

/**
 * The property of the `@Column` that declares the join column of `relation`,
 * which a read puts the key under. Undefined without one, and for a `@Column`
 * on the relation itself that is spelled like the join column: the related
 * entity goes there, so the key has the name `relationKeyProperty` gives.
 */
export function declaredKeyProperty(
  relation: string,
  joinColumn: string,
  columns: readonly ColumnMetadata[],
): string | undefined {
  const declared = columns.find((col) => col.name === joinColumn);
  const property = declared && (declared.propertyKey ?? declared.name);
  return property === relation && property === joinColumn ? undefined : property;
}

/** A `@ManyToOne` or owning `@OneToOne` with a single-column key, its join column resolved. */
interface KeyedRelation {
  joinColumn?: string;
  option?: { fkProperty?: string };
}

/**
 * What names the join column of `relation` in criteria, a `select` or the
 * fields of a row to save: its database name. These are resolved by property
 * first, so when another column's property has that name, it is the property
 * that holds the key instead.
 */
export function joinColumnField(
  relation: string,
  rel: KeyedRelation & { joinColumn: string },
  columns: readonly ColumnMetadata[] | undefined,
): string {
  const { joinColumn, option } = rel;
  if (!isOtherProperty(columns, joinColumn)) return joinColumn;
  const declared = columns?.find((col) => col.name === joinColumn);
  return declared?.propertyKey ?? relationKeyProperty(relation, joinColumn, columns, option?.fkProperty);
}

/** Whether `name` is the property of a column whose database name is another. */
export function isOtherProperty(columns: readonly ColumnMetadata[] | undefined, name: string): boolean {
  return !!columns?.some((col) => col.propertyKey === name && col.name !== name);
}

/**
 * The columns a row of `entityClass` holds under their properties: those the
 * class itself declares or inherits. The registered metadata of a SINGLE_TABLE
 * root also lists the columns of its subclasses, which rows of the root and
 * of the other subclasses do not have.
 */
export function columnsOf(entityClass: ClazzType<any>): readonly ColumnMetadata[] {
  return Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
}

/** The property a row of `rowClass` holds `column` under, or the column's name when none declares it. */
export function rowPropertyOf(rowClass: ClazzType<any>, column: string): string {
  return columnsOf(rowClass).find((col) => col.name === column)?.propertyKey ?? column;
}

/**
 * The properties a row of `rowClass` that was read may hold the single-column
 * key of `relation` under; the first one with a value counts.
 *
 * A read puts the key under the property that declares the join column. When
 * none does (see {@link declaredKeyProperty}), the key is under the
 * `fkProperty` or `${relation}Id` instead, and under the column's name for a
 * relation without `@RelationColumn`. Without a join column the relation's
 * own name stands for it.
 */
export function relationKeyProperties(rowClass: ClazzType<any>, relation: string, rel: KeyedRelation): string[] {
  const { joinColumn, option } = rel;
  if (!joinColumn) return [option?.fkProperty ?? `${relation}Id`, relation];
  const columns = columnsOf(rowClass);
  const property = declaredKeyProperty(relation, joinColumn, columns);
  if (property !== undefined) return [property];
  const shadow = option?.fkProperty ?? relationKeyProperty(relation, joinColumn, columns);
  return isOtherProperty(columns, joinColumn) ? [shadow] : [shadow, joinColumn];
}

/**
 * What `make` gives for the class of a row that a read of `entity` returned
 * or a write of `entity` was given, made once per class: the row may be of a
 * subclass, and its class decides which properties it holds its columns
 * under (see {@link columnsOf}).
 */
export function byRowClass<T>(
  entity: ClazzType<any>,
  make: (rowClass: ClazzType<any>) => T,
): (row: object) => T {
  const made = new Map<ClazzType<any>, T>();
  return (row) => {
    const rowClass = rowClassOf(entity, row);
    let result = made.get(rowClass);
    if (result === undefined) {
      result = make(rowClass);
      made.set(rowClass, result);
    }
    return result;
  };
}

/** A property or column of an entity that holds a key. */
export interface KeyField {
  entity: { name: string };
  columns: readonly ColumnMetadata[] | undefined;
  field: string;
}

/**
 * What turns a key as a row holds it under `from` into the form another row
 * holds the same key in under `to`. The two hold one value in the database,
 * but only one of them may have a transformer. Undefined when the forms are
 * the same.
 */
export function keyConversion(from: KeyField, to: KeyField): ((value: unknown) => unknown) | undefined {
  const source = columnNamed(from.columns, from.field);
  const target = columnNamed(to.columns, to.field);
  const writes = !!source && !!writeTransformer(source);
  const reads = !!target && !!writeTransformer(target) && hasCustomRead(target);
  if (!writes && !reads) return undefined;
  return (value) => {
    if (value === undefined || value === null || isSqlFragment(value)) return value;
    const stored = writes ? storedKeyValue(source, value) : value;
    return reads ? carriedKeyValue(to.entity, target, stored) : stored;
  };
}

/** The column of `columns` that `field` names, by property or else by database name. */
export function columnNamed(
  columns: readonly ColumnMetadata[] | undefined,
  field: string,
): ColumnMetadata | undefined {
  return columns?.find((col) => col.propertyKey === field) ?? columns?.find((col) => col.name === field);
}

/** Whether reads convert a value of `column` and writes do not convert it back: a `from` transformer alone. */
export function convertsOnReadOnly(column: ColumnMetadata): boolean {
  return hasCustomRead(column) && !writeTransformer(column);
}

/** Whether `column` has a transformer for writes alone, so a stored key cannot be put back in its property's form. */
export function convertsOnWriteOnly(column: ColumnMetadata): boolean {
  return !!writeTransformer(column) && !hasCustomRead(column);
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
