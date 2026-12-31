import { MetadataContext } from "../../../metadata/MetadataContext";
import type { ClazzType } from "../../../utils";
import type { TenantContext } from "../../entity-manager/read-context";

export type { TenantContext };

/** Work a flush writes in its own tenant context, whichever one `flush()` is called in. */
export interface InTenant {
  /** The context the row was read or the operation was queued in, or null to take that of the flush. */
  context: TenantContext;
}

/** Runs `work` in the tenant context of `entry`. */
export function inTenantOf<T>({ context }: InTenant, work: () => T): T {
  return MetadataContext.runCaptured(context, work as () => T | Promise<T>) as T;
}

/**
 * Splits `sorted` into stretches of one tenant context each. The order of
 * the classes stays, and within a class the rows of one tenant come
 * together: a batch writes one tenant's rows, and a switch between tenants
 * costs a round trip on PostgreSQL.
 */
export function byTenant<T extends InTenant & { entity: ClazzType<unknown> }>(
  sorted: readonly T[],
  indexMap: ReadonlyMap<ClazzType<unknown>, number>,
): Array<InTenant & { entries: T[] }> {
  const stretches: Array<InTenant & { entries: T[] }> = [];
  const add = (context: TenantContext, entries: readonly T[]): void => {
    const last = stretches[stretches.length - 1];
    if (last && sameContext(last.context, context)) last.entries.push(...entries);
    else stretches.push({ context, entries: [...entries] });
  };
  for (let start = 0, end = 0; start < sorted.length; start = end) {
    const index = indexMap.get(sorted[start].entity);
    const tenants: Array<InTenant & { entries: T[] }> = [];
    for (; end < sorted.length && indexMap.get(sorted[end].entity) === index; end++) {
      const { context } = sorted[end];
      const tenant = tenants.find((known) => sameContext(known.context, context));
      if (tenant) tenant.entries.push(sorted[end]);
      else tenants.push({ context, entries: [sorted[end]] });
    }
    for (const { context, entries } of tenants) add(context, entries);
  }
  return stretches;
}

function sameContext(a: TenantContext, b: TenantContext): boolean {
  return a?.tenantId === b?.tenantId && a?.unscoped === b?.unscoped;
}
