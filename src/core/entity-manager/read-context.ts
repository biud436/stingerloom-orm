import type { ClazzType } from "../../utils/types";
import { MetadataContext } from "../../metadata/MetadataContext";
import { SchemaQualifiedStrategy, SearchPathStrategy, type TenantQueryStrategy } from "../TenantQueryStrategy";

/** A tenant context to run work in later, or null for the one active then. */
export type TenantContext = ReturnType<typeof MetadataContext.capture>;

/** What tells whether tenants have tables of their own. */
export interface TenantTables {
  isPostgres(): boolean;
  getTenantStrategy?(): TenantQueryStrategy | undefined;
  /** The schema a shared table is pinned to. */
  resolveEntitySchema?(entity: ClazzType<unknown>): string | undefined;
}

/**
 * Whether each tenant has a table of `entity` in a schema of its own, where
 * the same key names another row: under `search_path` and `schema_qualified`
 * on PostgreSQL, unless the table is shared.
 */
export function hasTablePerTenant(tables: TenantTables, entity: ClazzType<unknown>): boolean {
  if (!tables.isPostgres()) return false;
  const strategy = tables.getTenantStrategy?.();
  if (!(strategy instanceof SearchPathStrategy) && !(strategy instanceof SchemaQualifiedStrategy)) return false;
  return tables.resolveEntitySchema?.(entity) === undefined;
}

/**
 * The tenant context a row of `entity` read now comes from, for the loads of
 * its lazy relations later. Outside any context the row is one of the default
 * schema, and so are the rows its keys name.
 */
export function readContext(tables: TenantTables, entity: ClazzType<unknown>): TenantContext {
  const context = MetadataContext.capture();
  if (context !== null || !hasTablePerTenant(tables, entity)) return context;
  return { tenantId: "public", unscoped: false };
}
