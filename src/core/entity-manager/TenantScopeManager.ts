/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw } from "../../utils/sqlTag";
import { ClazzType } from "../../utils";
import { MetadataContext } from "../../metadata/MetadataContext";
import { Conditions } from "../Conditions";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import {
  getTenantColumnMetadata,
  isNonTenantEntity,
} from "../../decorators/TenantColumn";
import { getEntitySchema } from "../../decorators/Entity";
import {
  TenantQueryStrategy,
  SearchPathStrategy,
  SchemaQualifiedStrategy,
  TenantColumnStrategy,
  DatabaseStrategy,
} from "../TenantQueryStrategy";
import type { DatabaseClientOptions } from "../DatabaseClientOptions";
import type { EntityManagerInternals } from "../EntityManagerInternals";
import { isInternalQuery } from "./internal-query";

/** Tenant-column strategy configuration (null when strategy is not "tenant_column"). */
export interface TenantColumnConfig {
  name: string;
  type: "varchar" | "uuid" | "int" | "bigint";
  length?: number;
}

/**
 * Owns the tenant-scoping state and logic extracted from EntityManager:
 * the active `TenantQueryStrategy`, the tenant-column configuration, and
 * the read/write scoping rules (WHERE injection, INSERT auto-fill, raw-query
 * bypass warning).
 *
 * The facade keeps thin delegators plus live accessors for the state tests
 * reassign directly (`em.tenantStrategy`, `em.rawQueryTenantWarned`).
 * Warnings log through `ctx.getLogger()` — the EntityManager's own Logger
 * instance — so `jest.spyOn((em as any).logger, "warn")` keeps observing them.
 *
 * @internal Package-internal — not a public API.
 */
/**
 * Which table a tenant predicate is written against.
 *
 * - `"auto"`: the entity's own table. For a JOINED child, whose tenant column
 *   lives on the root, the predicate goes through a primary-key subquery.
 * - `"root"`: the statement targets (or JOINs, under the given name) the table
 *   that physically holds the tenant column, so the column is named directly.
 */
export type TenantTableTarget = "auto" | "root";

export class TenantScopeManager {
  strategy: TenantQueryStrategy = new SearchPathStrategy();
  columnConfig: TenantColumnConfig | null = null;
  onMissingContext: "throw" | "warn" | "allow" = "warn";
  readonly rawQueryWarnedCallSites = new Set<string>();
  private readonly missingContextWarnedEntities = new Set<Function>();
  private readonly upsertSuppressedWarnedEntities = new Set<Function>();
  /**
   * Table name → PostgreSQL schema for entities pinned via
   * `@Entity({ schema })` (or `@NonTenantEntity()` under a schema-based
   * strategy). Filled by SchemaRegistrar as entities are registered and
   * consulted by `wrapTable()`, which only receives the table name.
   */
  private readonly pinnedSchemas = new Map<string, string>();

  constructor(private readonly ctx: EntityManagerInternals) {}

  /** Applies the `tenantStrategy` connection options (connect()/attach() path). */
  configure(options: DatabaseClientOptions): void {
    if (options.tenantStrategy === "schema_qualified") {
      this.strategy = new SchemaQualifiedStrategy();
    } else if (options.tenantStrategy === "tenant_column") {
      this.strategy = new TenantColumnStrategy(
        options.tenantColumnName ?? "tenant_id",
      );
      this.columnConfig = {
        name: options.tenantColumnName ?? "tenant_id",
        type: options.tenantColumnType ?? "varchar",
        length:
          options.tenantColumnType == null ||
          options.tenantColumnType === "varchar"
            ? options.tenantColumnLength ?? 64
            : undefined,
      };
      this.onMissingContext = options.tenantOnMissingContext ?? "warn";
    } else if (options.tenantStrategy === "database") {
      this.strategy = new DatabaseStrategy();
    }
  }

  /**
   * Clears the per-instance warning dedup state (propagateShutdown path).
   *
   * The pinned schemas stay: they describe the registered entities, and
   * `propagateShutdown()` leaves the connection usable unless it is asked
   * to close it — a query after it must still reach the pinned schema.
   */
  reset(): void {
    this.rawQueryWarnedCallSites.clear();
    this.missingContextWarnedEntities.clear();
    this.upsertSuppressedWarnedEntities.clear();
  }

  /**
   * Wrap a table name with optional schema qualification for multi-tenant queries.
   * Uses the configured TenantQueryStrategy to determine whether to prefix with tenant schema.
   * A table pinned to a schema (see {@link pinTableSchema}) is always emitted
   * as `"schema"."table"`, whatever tenant is active.
   */
  wrapTable(tableName: string): string {
    const isPostgres = this.ctx.isPostgres();
    const tenant = isPostgres ? MetadataContext.getCurrentTenant() : "public";
    const pinned = isPostgres ? this.pinnedSchemas.get(tableName) : undefined;
    return this.strategy.qualifyTable(
      tableName,
      tenant,
      (n) => this.ctx.wrap(n),
      pinned,
    );
  }

  /**
   * True when the active strategy encodes the tenant as a PostgreSQL schema
   * (`search_path` / `schema_qualified`). Under those, `@NonTenantEntity()`
   * has to keep the table in the connection's default schema — otherwise the
   * "global" table would be looked up inside every tenant schema.
   */
  private isSchemaScopedStrategy(): boolean {
    return (
      this.strategy instanceof SearchPathStrategy ||
      this.strategy instanceof SchemaQualifiedStrategy
    );
  }

  /**
   * Resolves the schema an entity's table is pinned to, or `undefined` when
   * the table follows the connection default and the tenant strategy.
   *
   *   - `@Entity({ schema })` (and the code-first `schema` option) wins.
   *   - `@NonTenantEntity()` under `search_path` / `schema_qualified` pins the
   *     table to the connection's default schema, so one decorator means
   *     "global table" under every strategy.
   *
   * PostgreSQL only — MySQL and SQLite have no schema to pin to.
   */
  resolveEntitySchema<T>(entity: ClazzType<T>): string | undefined {
    if (!this.ctx.isPostgres()) return undefined;
    const explicit = getEntitySchema(entity);
    if (explicit) return explicit;
    if (isNonTenantEntity(entity) && this.isSchemaScopedStrategy()) {
      return this.ctx.getSchema() ?? "public";
    }
    return undefined;
  }

  /** Records that `tableName` lives in `schema` for {@link wrapTable}. */
  pinTableSchema(tableName: string, schema: string): void {
    this.pinnedSchemas.set(tableName, schema);
  }

  /** The schema `tableName` is pinned to, if any. */
  getPinnedSchema(tableName: string): string | undefined {
    return this.pinnedSchemas.get(tableName);
  }

  /**
   * Returns true when the entity is tenant-scoped under the current strategy.
   * False when tenant_column strategy is inactive or the entity is
   * `@NonTenantEntity()`.
   */
  isTenantScopedEntity<T>(entity: ClazzType<T>): boolean {
    return this.columnConfig !== null && !isNonTenantEntity(entity);
  }

  /**
   * Returns a `tenant = ?` predicate for inclusion in WHERE, or null when no
   * filter should be applied. Consolidates the "should I scope this query?"
   * logic in one place so the read/write paths stay symmetrical.
   *
   * Returns null when:
   *   - strategy is not `"tenant_column"`
   *   - entity is `@NonTenantEntity()`
   *   - the current context is unscoped (`MetadataContext.runUnscoped`)
   *   - the current tenant is `"public"` (explicit admin context, or no
   *     context active — the latter goes through `onMissingContext` first)
   *
   * The explicit `"public"` case (`MetadataContext.run("public", ...)`) is
   * intentional: reads against the public context are unfiltered so
   * admin/bootstrapping code continues to work. When **no context is active
   * at all** the `tenantOnMissingContext` policy decides instead: `"throw"`
   * rejects (symmetrical with INSERT), `"warn"` logs once per entity class
   * and stays unfiltered, `"allow"` stays silent. Write paths disallow
   * `"public"` via `applyTenantColumnOnInsert` regardless of the policy.
   *
   * @param entity         Entity class
   * @param tableAliasOrName  When provided, qualifies the column (for JOINs).
   */
  buildTenantWhereClause<T>(
    entity: ClazzType<T>,
    tableAliasOrName?: string,
    tenantTable: TenantTableTarget = "auto",
  ): Sql | null {
    const config = this.columnConfig;
    if (!config) return null;
    if (isNonTenantEntity(entity)) return null;
    if (MetadataContext.isUnscoped()) return null;
    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public") {
      if (!MetadataContext.isActive()) {
        this.enforceMissingContextPolicy(entity, config);
      }
      return null;
    }

    const columnName = this.resolveTenantColumnName(entity);
    if (tenantTable === "auto") {
      const viaRoot = this.buildJoinedChildPredicate(
        entity,
        columnName,
        tenant,
        tableAliasOrName,
      );
      if (viaRoot) return viaRoot;
    }
    const col = tableAliasOrName
      ? `${this.ctx.wrap(tableAliasOrName)}.${this.ctx.wrap(columnName)}`
      : this.ctx.wrap(columnName);
    return Conditions.equals(col, tenant);
  }

  /**
   * A JOINED (table-per-type) child keeps the tenant column on the root table
   * only, so a statement against the child's table cannot name it. The
   * predicate goes through the shared primary key instead:
   * `pk IN (SELECT pk FROM root WHERE tenant = ?)`, with every column of a
   * composite key: `(a, b) IN (SELECT a, b ...)`. Correct whether or not the
   * statement also JOINs the root. Null for every other entity.
   */
  private buildJoinedChildPredicate<T>(
    entity: ClazzType<T>,
    columnName: string,
    tenant: string,
    tableAliasOrName?: string,
  ): Sql | null {
    const inheritance = this.ctx.getInheritanceResolver();
    if (
      !inheritance.isChildEntity(entity) ||
      inheritance.getStrategy(entity) !== "JOINED"
    ) {
      return null;
    }
    const root = inheritance.getRoot(entity);
    const resolver = this.ctx.getResolver();
    const rootMeta = root ? resolver.resolveEntityMetadata(root) : undefined;
    if (!rootMeta) return null;
    const key = rootMeta.columns
      .filter((c) => c.options?.primary)
      .map((c) => this.ctx.wrap(c.name));
    if (key.length === 0) return null;

    const outer = key.map((name) =>
      tableAliasOrName ? `${this.ctx.wrap(tableAliasOrName)}.${name}` : name,
    );
    const outerKey = outer.length === 1 ? outer[0] : `(${outer.join(", ")})`;
    return sql`${raw(outerKey)} IN (SELECT ${raw(key.join(", "))} FROM ${raw(
      this.ctx.wrapTable(rootMeta.name),
    )} WHERE ${raw(this.ctx.wrap(columnName))} = ${tenant})`;
  }

  /**
   * Applies the `tenantOnMissingContext` policy when a tenant-scoped
   * SELECT/UPDATE/DELETE is built with no `MetadataContext.run()` active.
   * Without a tenant to bind, the statement runs unfiltered across every
   * tenant — historically a silent fail-open (only INSERT failed loud).
   *
   *   - `"throw"`: reject with `MISSING_TENANT_CONTEXT`.
   *   - `"warn"` (default): log once per entity class, keep the unfiltered
   *     statement for backward compatibility.
   *   - `"allow"`: sanctioned unfiltered access, no log.
   */
  private enforceMissingContextPolicy<T>(
    entity: ClazzType<T>,
    config: TenantColumnConfig,
  ): void {
    if (this.onMissingContext === "allow") return;

    if (this.onMissingContext === "throw") {
      throw new OrmError(
        OrmErrorCode.MISSING_TENANT_CONTEXT,
        `Cannot build a tenant-scoped statement for '${entity.name}' without an active tenant context ` +
          `(tenantOnMissingContext: "throw"). Wrap the call in MetadataContext.run("<tenant>", ...), ` +
          `use MetadataContext.runUnscoped() for intentional cross-tenant access, or mark the entity ` +
          `with @NonTenantEntity() if it is intentionally global.`,
      );
    }

    if (this.missingContextWarnedEntities.has(entity)) return;
    this.missingContextWarnedEntities.add(entity);
    this.ctx.getLogger().warn(
      `[multi-tenancy] '${entity.name}' queried with no active tenant context — the statement is NOT ` +
        `filtered by ${config.name} and touches every tenant's rows. Wrap the call in ` +
        `MetadataContext.run("<tenant>", ...), use MetadataContext.runUnscoped() when cross-tenant ` +
        `access is intended, or set tenantOnMissingContext: "allow" to silence this warning ` +
        `("throw" rejects instead and becomes the default in the next major version). ` +
        `Warned once per entity class.`,
    );
  }

  /**
   * Resolves the DB column name used by the tenant discriminator for this
   * entity. Honors an explicit `@TenantColumn({ name })` override, else the
   * column the property actually maps to, else the global config default.
   *
   * The middle step matters under a {@link NamingStrategy}: `applyNamingStrategy`
   * rewrites `column.name` for every non-explicit column (so `tenantId` becomes
   * `tenant_id` in the DDL) but does not propagate the rename into
   * `TENANT_COLUMN_TOKEN`. Reading the property key back would then emit a
   * predicate against a column that does not exist.
   */
  resolveTenantColumnName<T>(entity: ClazzType<T>): string {
    const userDeclared = getTenantColumnMetadata(entity);
    if (userDeclared?.name) return userDeclared.name;
    const propertyKey = userDeclared?.propertyKey ?? this.columnConfig!.name;
    return this.resolveColumnNameForProperty(entity, propertyKey);
  }

  /**
   * The DB column the given property maps to, or the property key itself when
   * the entity has no such column (or no metadata yet).
   */
  private resolveColumnNameForProperty<T>(
    entity: ClazzType<T>,
    propertyKey: string,
  ): string {
    const columns =
      this.ctx.getResolver().resolveEntityMetadata(entity)?.columns ?? [];
    const declared = columns.find(
      (col) => (col.propertyKey ?? col.name) === propertyKey,
    );
    return declared?.name ?? propertyKey;
  }

  /**
   * Applies tenant-column strategy to an item before INSERT:
   *   - Populates the tenant column from `MetadataContext` when missing.
   *   - Throws `MISSING_TENANT_CONTEXT` when no tenant is active on a
   *     tenant-scoped entity.
   *   - Throws `TENANT_MISMATCH` when the caller supplied a tenant value that
   *     disagrees with the current context (fail-loud; silent-replace would
   *     hide bugs).
   *
   * No-op when the strategy is not `"tenant_column"` or the entity is
   * `@NonTenantEntity()`.
   */
  applyTenantColumnOnInsert<T>(entity: ClazzType<T>, item: Partial<T>): void {
    const config = this.columnConfig;
    if (!config) return;
    if (isNonTenantEntity(entity)) return;

    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public") {
      throw new OrmError(
        OrmErrorCode.MISSING_TENANT_CONTEXT,
        `Cannot INSERT into tenant-scoped entity '${entity.name}' without an active tenant context. ` +
          `Wrap the call in MetadataContext.run("<tenant>", ...), or mark the entity with @NonTenantEntity() ` +
          `if it is intentionally global.`,
      );
    }

    // Determine where to write the tenant value:
    //   - If the user declared @TenantColumn, use the property key they chose.
    //   - Otherwise the column was implicitly injected; fall back to the column name.
    const userDeclared = getTenantColumnMetadata(entity);
    const propKey = userDeclared?.propertyKey ?? config.name;
    const colName = userDeclared?.name ?? config.name;

    const supplied =
      (item as any)[propKey] !== undefined
        ? (item as any)[propKey]
        : (item as any)[colName];

    if (supplied !== undefined && supplied !== null && supplied !== tenant) {
      throw new OrmError(
        OrmErrorCode.TENANT_MISMATCH,
        `Tenant mismatch on INSERT into '${entity.name}': supplied tenant='${supplied}' ` +
          `but MetadataContext tenant='${tenant}'. The supplied value is rejected to catch bugs early. ` +
          `Omit the tenant field so the ORM can auto-fill it, or run inside the matching context.`,
      );
    }

    (item as any)[propKey] = tenant;
    if (propKey !== colName) {
      (item as any)[colName] = tenant;
    }
  }

  /**
   * Rejects an UPDATE payload that names a tenant other than the active one.
   *
   * The INSERT counterpart ({@link applyTenantColumnOnInsert}) fills the value
   * in and fails loud on a mismatch; the UPDATE branch cannot fill anything in
   * (the row's owner is whatever the guarded WHERE matched), so it only
   * rejects. A payload carrying the *current* tenant — every entity a
   * `find()` hydrated does — is accepted and then dropped from the SET list by
   * the caller, so ownership is never rewritten by a save.
   *
   * No-op under exactly the conditions where {@link buildTenantWhereClause}
   * emits no predicate: strategy inactive, `@NonTenantEntity()`,
   * `runUnscoped()`, or the explicit `"public"` admin context.
   */
  assertTenantColumnOnUpdate<T>(entity: ClazzType<T>, item: Partial<T>): void {
    const config = this.columnConfig;
    if (!config) return;
    if (isNonTenantEntity(entity)) return;
    if (MetadataContext.isUnscoped()) return;

    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public") return;

    const userDeclared = getTenantColumnMetadata(entity);
    const propKey = userDeclared?.propertyKey ?? config.name;
    const colName = this.resolveTenantColumnName(entity);
    const supplied =
      (item as any)[propKey] !== undefined
        ? (item as any)[propKey]
        : (item as any)[colName];

    if (supplied !== undefined && supplied !== null && supplied !== tenant) {
      const shown =
        typeof supplied === "string" || typeof supplied === "number"
          ? `'${supplied}'`
          : "a SQL expression";
      throw new OrmError(
        OrmErrorCode.TENANT_MISMATCH,
        `Tenant mismatch on UPDATE of '${entity.name}': the payload sets ${colName} to ${shown} ` +
          `while MetadataContext tenant='${tenant}'. A write never moves a row between tenants — ` +
          `omit the tenant field, or run inside the matching context.`,
      );
    }
  }

  /**
   * Rejects the key a relation gives the tenant column when it is another
   * tenant's. The column belongs to the relation's foreign key as well, for
   * example in a key over `(tenant_id, user_id)`, and a write takes its value
   * from the context, never from the relation. Without a tenant context,
   * {@link applyTenantColumnOnInsert} refuses the INSERT itself.
   */
  assertRelatedTenant<T>(entity: ClazzType<T>, relation: string, key: unknown): void {
    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public" || key === undefined || key === null || String(key) === tenant) return;
    const shown = typeof key === "object" ? "a SQL expression" : `'${String(key)}'`;
    throw new OrmError(
      OrmErrorCode.TENANT_MISMATCH,
      `Tenant mismatch on a write of '${entity.name}': its relation '${relation}' names a row of tenant ${shown} ` +
        `while MetadataContext tenant='${tenant}'. The foreign key of '${relation}' holds the tenant column, and a ` +
        `write never moves a row between tenants. Use a related row of the same tenant, or run inside the matching context.`,
    );
  }

  /**
   * The UpdateQueryBuilder counterpart of {@link assertTenantColumnOnUpdate}:
   * its SET values are rendered before they reach the executor, so the column
   * names are checked instead of the values. Rejects any attempt to write the
   * tenant discriminator while a tenant predicate applies.
   */
  assertTenantColumnNotInSetColumns<T>(
    entity: ClazzType<T>,
    setColumns: readonly string[],
  ): void {
    if (setColumns.length === 0) return;
    if (!this.columnConfig) return;
    if (isNonTenantEntity(entity)) return;
    if (MetadataContext.isUnscoped()) return;
    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public") return;

    const colName = this.resolveTenantColumnName(entity);
    if (!setColumns.includes(colName)) return;

    throw new OrmError(
      OrmErrorCode.TENANT_MISMATCH,
      `Tenant mismatch on UPDATE of '${entity.name}': the statement writes ${colName}, the tenant ` +
        `discriminator, while MetadataContext tenant='${tenant}'. A write never moves a row between ` +
        `tenants — drop the column from .set(), or use MetadataContext.runUnscoped() when a ` +
        `deliberate cross-tenant move is what you mean.`,
    );
  }

  /**
   * Warns once per entity class that an upsert wrote fewer rows than it was
   * given: the conflicting row belongs to another tenant, so the conflict
   * branch left it alone. Silence is the alternative — the statement itself
   * cannot report which row it skipped.
   */
  warnTenantUpsertSuppressed<T>(entity: ClazzType<T>, columnName: string): void {
    if (this.upsertSuppressedWarnedEntities.has(entity)) return;
    this.upsertSuppressedWarnedEntities.add(entity);
    this.ctx.getLogger().warn(
      `[multi-tenancy] upsert on '${entity.name}' skipped at least one row whose ${columnName} ` +
        `belongs to another tenant — the conflict branch never rewrites a foreign row, so those ` +
        `rows are reported as not affected. Warned once per entity class.`,
    );
  }

  /**
   * Emit a one-time-per-call-site warning when `em.query()` is invoked under
   * an active tenant context while the `"tenant_column"` strategy is in use.
   *
   * Raw SQL bypasses the automatic `WHERE tenant_id = ?` injection that the
   * strategy applies to `find()` / query builders / relation loaders, so a
   * hand-written query can silently return or mutate rows belonging to other
   * tenants. The warning is suppressed when:
   *
   * - the strategy is not `tenant_column` (other strategies scope at the
   *   connection/schema level, so raw SQL is still safe)
   * - no tenant context is active (bootstrap/admin path)
   * - the current context is in `runUnscoped()` mode (user opted in)
   * - the statement is one the ORM built itself: the query builder, the
   *   write buffer and the raw pipeline issue theirs inside
   *   `runInternalQuery()`
   *
   * @param entry The public `query()` the caller invoked — the call site the
   *   warning names is the frame that called it.
   */
  warnIfRawQueryBypassesTenant(entry: (...args: any[]) => unknown): void {
    if (this.columnConfig === null) return;
    if (isInternalQuery()) return;
    if (!MetadataContext.isActive()) return;
    if (MetadataContext.isUnscoped()) return;
    const tenant = MetadataContext.getCurrentTenant();
    if (tenant === "public") return;

    const callerFrame = rawQueryCallSite(entry);
    if (this.rawQueryWarnedCallSites.has(callerFrame)) return;
    this.rawQueryWarnedCallSites.add(callerFrame);

    this.ctx.getLogger().warn(
      `[multi-tenancy] em.query() called under tenant="${tenant}" — raw SQL ` +
        `bypasses automatic WHERE ${this.columnConfig.name} injection. ` +
        `Filter by the tenant column manually, or wrap the call in ` +
        `MetadataContext.runUnscoped() when cross-tenant access is intended. ` +
        `Call site: ${callerFrame}`,
    );
  }

  /**
   * Checks if a tenant context (MetadataContext.run) is active.
   * Logs a warning if not — useful in middleware/guards to catch missing context early.
   * @returns true if tenant context is active, false if falling back to "public"
   */
  assertTenantContext(): boolean {
    if (MetadataContext.isActive()) {
      return true;
    }
    this.ctx.getLogger().warn(
      `[multi-tenancy] No tenant context active — query will use "public" schema. ` +
        `Wrap your code in MetadataContext.run(tenantId, callback).`,
    );
    return false;
  }
}

/**
 * The frame that called `entry`, which a raw-query warning names and is
 * deduplicated by. `Error.captureStackTrace` leaves out `entry` and every
 * frame above it, so the ORM's own frames are gone even in a bundle, where
 * they share one file with the application's. Of the frames left, those the
 * ORM's install path or Node identifies (a facade such as
 * `MultiTenantEntityManager`) give way to the first one outside them.
 */
function rawQueryCallSite(entry: (...args: any[]) => unknown): string {
  const trace: { stack?: string } = {};
  Error.captureStackTrace(trace, entry);
  const frames = (trace.stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "));
  return (
    frames.find(
      (frame) =>
        !frame.includes("node:internal") &&
        !/stingerloom-orm[/\\](src|dist)[/\\]/.test(frame) &&
        !/node_modules[/\\]@stingerloom[/\\]orm[/\\]/.test(frame),
    ) ??
    frames[0] ??
    "(unknown)"
  );
}
