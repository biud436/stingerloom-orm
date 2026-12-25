/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import { COLUMN_TOKEN, type ColumnType } from "../../decorators/Column";
import {
  MANY_TO_ONE_TOKEN,
  ManyToOneMetadata,
} from "../../decorators/ManyToOne";
import {
  ONE_TO_ONE_TOKEN,
  OneToOneMetadata,
} from "../../decorators/OneToOne";
import type { RelationColumnMetadata } from "../../decorators/RelationColumn";
import { ColumnMetadata } from "../../scanner/ColumnScanner";

/**
 * Shared FK-type inference for the DDL generators.
 *
 * `SchemaGenerator` (CREATE TABLE), `SchemaDiff` (migration diffing) and
 * `SchemaRegistrar` (a missing join column) all derive the type of a join
 * column that declares none from the column it holds. Answering differently
 * would make CREATE TABLE and the schema diff disagree on the FK type, which
 * turns into a migration that re-alters the column on every sync. Single
 * source of truth lives here.
 */

/**
 * The column a join column holds: the one the relation references, by DB
 * column or property, or the primary key when it names none.
 *
 * An enum or array column gives way to the key as well. Its type is made of
 * more than a type name and a length, and on PostgreSQL an enum belongs to
 * the column that declares it. Such a join column needs a `@Column`.
 */
export function joinColumnSource(
  columns: readonly ColumnMetadata[],
  referencedColumn?: string,
): ColumnMetadata | undefined {
  const named = referencedColumn ? columnNamed(columns, referencedColumn) : undefined;
  const type = named?.options?.type;
  return named && type !== "enum" && type !== "array" ? named : primaryOf(columns);
}

/** What a join column takes from the column it holds. */
export interface JoinColumnShape {
  type: ColumnType;
  length?: number;
  precision?: number;
  scale?: number;
}

type SizedColumn = { options?: Partial<JoinColumnShape> };

/**
 * The type and size of a join column that holds `held`, a column of an
 * entity with the primary key `key`: those of `held`, unless the relation
 * declares a type. A declared varchar or char is as long as `held`.
 *
 * An existing column that is wider stays as it is (see `holdsReferenced()`
 * in SchemaDiff): earlier versions sized every join column after the key.
 */
export function joinColumnShape(
  key: SizedColumn | undefined,
  held: SizedColumn | undefined,
  declaredType?: ColumnType,
): JoinColumnShape {
  const { type, length, precision, scale } = held?.options ?? {};
  if (held === key) return { type: declaredType ?? type ?? "int", length };
  if (!declaredType || declaredType === type) return { type: type ?? "int", length, precision, scale };
  if (!isText(declaredType)) return { type: declaredType };
  // MySQL wants a length, which not every type has.
  return { type: declaredType, length: isText(type) ? length : length || (type === "uuid" ? 36 : 255) };
}

const isText = (type: unknown): boolean => type === "varchar" || type === "char";

/**
 * {@link joinColumnShape} for a @RelationColumn of `entity`, whose
 * `referencedColumn` goes before the `references` option of the relation.
 * `holdsOther` says whether it holds another column than the primary key.
 */
export function inferJoinColumnShape<T>(
  entity: ClazzType<T>,
  { propertyKey, type, referencedColumn }: Pick<RelationColumnMetadata, "propertyKey" | "type" | "referencedColumn">,
): JoinColumnShape & { holdsOther: boolean } {
  const { columns, references } = findRelated(entity, propertyKey) ?? { columns: [] };
  const key = primaryOf(columns);
  const held = joinColumnSource(columns, referencedColumn ?? references);
  return { ...joinColumnShape(key, held, type), holdsOther: held !== key };
}

/**
 * The column of the entity a relation targets that one column of a key
 * over several columns holds, named by DB column or property — the column
 * whose type and length that FK column takes.
 */
export function inferRelatedColumn<T>(
  entity: ClazzType<T>,
  propertyKey: string,
  referencedColumn: string,
): ColumnMetadata | undefined {
  const related = findRelated(entity, propertyKey);
  return related && columnNamed(related.columns, referencedColumn);
}

/** The primary key of an entity with these columns, the first column of several. */
export function primaryOf(columns: readonly ColumnMetadata[]): ColumnMetadata | undefined {
  return columns.find((col) => col.options?.primary);
}

function columnNamed(columns: readonly ColumnMetadata[], name: string): ColumnMetadata | undefined {
  return columns.find((col) => col.name === name) ?? columns.find((col) => col.propertyKey === name);
}

/** The columns of the entity a relation targets, and the one its `references` option names. */
function findRelated<T>(
  entity: ClazzType<T>,
  propertyKey: string,
): { columns: ColumnMetadata[]; references?: string } | undefined {
  const manyToOnes = (Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity) ??
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity.prototype) ??
    []) as ManyToOneMetadata<any>[];
  const m2o = manyToOnes.find((r) => r.columnName === propertyKey);
  if (m2o) {
    return { columns: columnsOf(m2o.getMappingEntity() as ClazzType<any>), references: m2o.references };
  }

  const oneToOnes = (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entity) ??
    []) as OneToOneMetadata<any>[];
  const o2o = oneToOnes.find((r) => r.propertyKey === propertyKey);
  return o2o && { columns: columnsOf(o2o.getRelatedEntity() as ClazzType<any>) };
}

function columnsOf(entity: ClazzType<any> | undefined): ColumnMetadata[] {
  if (!entity) return [];
  return (Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ?? []) as ColumnMetadata[];
}
