/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import { COLUMN_TOKEN, ColumnType } from "../../decorators/Column";
import {
  MANY_TO_ONE_TOKEN,
  ManyToOneMetadata,
} from "../../decorators/ManyToOne";
import {
  ONE_TO_ONE_TOKEN,
  OneToOneMetadata,
} from "../../decorators/OneToOne";
import { ColumnMetadata } from "../../scanner/ColumnScanner";

/**
 * Shared FK-type inference for the DDL generators.
 *
 * `SchemaGenerator` (CREATE TABLE) and `SchemaDiff` (migration diffing) both
 * derive the type of a `@RelationColumn` FK column from the referenced
 * entity's primary key. The two used to carry verbatim copies of these
 * helpers — fixing one without the other would make CREATE TABLE and the
 * schema diff disagree on the FK type, which turns into a migration that
 * re-alters the column on every sync. Single source of truth lives here.
 */

/**
 * Infers the PK type of the target entity referenced by @RelationColumn.
 * Looks up the target entity in either ManyToOne or OneToOne metadata and
 * returns its PK type, or null when the property has no relation metadata.
 */
export function inferRelatedPkType<T>(
  entity: ClazzType<T>,
  propertyKey: string,
): ColumnType | null {
  const related = findRelatedEntity(entity, propertyKey);
  return related ? findPrimaryKeyType(related) : null;
}

/**
 * The declared `length` of the PK a @RelationColumn references, so that the
 * FK column is as wide as the key it holds — `VARCHAR(36)` for a
 * `VARCHAR(36)` key, which is what synchronize creates.
 */
export function inferRelatedPkLength<T>(
  entity: ClazzType<T>,
  propertyKey: string,
): number | undefined {
  const related = findRelatedEntity(entity, propertyKey);
  if (!related) return undefined;
  const columns = (Reflect.getMetadata(COLUMN_TOKEN, related.prototype) ??
    []) as ColumnMetadata[];
  return columns.find((col) => col.options?.primary)?.options?.length;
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
  const related = findRelatedEntity(entity, propertyKey);
  if (!related) return undefined;
  const columns = (Reflect.getMetadata(COLUMN_TOKEN, related.prototype) ??
    []) as ColumnMetadata[];
  return (
    columns.find((col) => col.name === referencedColumn) ??
    columns.find((col) => col.propertyKey === referencedColumn)
  );
}

function findRelatedEntity<T>(
  entity: ClazzType<T>,
  propertyKey: string,
): ClazzType<any> | null {
  const manyToOnes = (Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity) ??
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity.prototype) ??
    []) as ManyToOneMetadata<any>[];
  const m2o = manyToOnes.find((r) => r.columnName === propertyKey);
  if (m2o) return m2o.getMappingEntity() as ClazzType<any>;

  const oneToOnes = (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entity) ??
    []) as OneToOneMetadata<any>[];
  const o2o = oneToOnes.find((r) => r.propertyKey === propertyKey);
  if (o2o) return o2o.getRelatedEntity() as ClazzType<any>;

  return null;
}

/**
 * Returns the declared type of the entity's primary-key column.
 *
 * For a composite PK (multiple `@PrimaryColumn`s) only the first primary
 * column's type is returned; a key over several columns types each of its
 * columns from the column it references ({@link inferRelatedColumn}).
 */
export function findPrimaryKeyType<T>(
  entity: ClazzType<T>,
): ColumnType | null {
  const columns = (Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ??
    []) as ColumnMetadata[];
  const pk = columns.find((col) => col.options?.primary);
  return (pk?.options?.type as ColumnType) ?? null;
}
