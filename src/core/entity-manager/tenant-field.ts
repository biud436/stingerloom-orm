import { getTenantColumnMetadata } from "../../decorators/TenantColumn";
import type { ColumnMetadata } from "../../scanner/ColumnScanner";
import type { ClazzType } from "../../utils/types";

/** The tenant column of an entity: its database name, and the property a row holds it under. */
export interface TenantField {
  column: string;
  property: string;
  /** Whether the column holds numbers. The tenant of a context is always text. */
  numeric: boolean;
}

const NUMERIC_TYPES = new Set(["int", "number", "float", "double", "bigint", "decimal"]);

/**
 * The tenant column among `columns`, those of `entity`. `configured` is the
 * connection's `tenantColumnName`.
 *
 * `@TenantColumn` names the property. Without it the column is the one the
 * ORM adds, or a `@Column` the entity declares for it under the same
 * property or database name, as in `@Column({ name: "tenant_id" }) tenantId`.
 */
export function tenantFieldOf(
  entity: ClazzType<unknown>,
  columns: readonly ColumnMetadata[],
  configured: string,
): TenantField {
  const declared = getTenantColumnMetadata(entity);
  const propertyOf = (col: ColumnMetadata) => col.propertyKey ?? col.name;
  const holder = declared
    ? columns.find((col) => propertyOf(col) === declared.propertyKey)
    : (columns.find((col) => propertyOf(col) === configured) ?? columns.find((col) => col.name === configured));
  const property = declared?.propertyKey ?? (holder ? propertyOf(holder) : configured);
  return {
    property,
    column: declared?.name ?? holder?.name ?? property,
    numeric: NUMERIC_TYPES.has(holder?.options?.type ?? ""),
  };
}
