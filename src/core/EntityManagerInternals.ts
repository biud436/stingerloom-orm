/* eslint-disable @typescript-eslint/no-explicit-any */
import type { EntityManager } from "./EntityManager";
import type { RelationMetadataResolver } from "./RelationMetadataResolver";
import type { CascadeHandler } from "./CascadeHandler";
import type { InheritanceResolver } from "./InheritanceResolver";
import type { EntityEventEmitter } from "./EntityEventEmitter";
import type { RelationLoader } from "./RelationLoader";
import type { AggregateQueryHandler } from "./AggregateQueryHandler";
import type { RelationTreeNode } from "./RelationTree";
import { ClazzType, Logger } from "../utils";
import { ISqlDriver } from "../dialects/SqlDriver";
import { IDatabaseType } from "../dialects/mysql/MySqlConnector";
import { TransactionSessionManager } from "../dialects/TransactionSessionManager";
import { FindOption, LockMode, UpdateData, WhereClause } from "../dialects/FindOption";
import { ReplicationNodeConfig } from "../dialects/ReplicationRouter";
import { DeleteResult } from "../types/DeleteResult";
import { EntityResult } from "../types/EntityResult";
import { ISelectOption } from "../dialects/ISelectOption";
import { EntitySubscriber } from "./EntitySubscriber";
import { SchemaDialect } from "./generators/SchemaGenerator";
import { SynchronizePolicy } from "./DatabaseClientOptions";
import { ColumnMetadata } from "../scanner";
import type { TenantQueryStrategy } from "./TenantQueryStrategy";
import type { ExecuteTransactionOptions } from "./entity-manager/types";

/**
 * Interface that exposes EntityManager internals to extracted handler classes.
 * Handlers depend on this interface rather than EntityManager itself to avoid circular references.
 *
 * @internal Package-internal — not a public API.
 */
export interface EntityManagerInternals {
  wrap(col: string): string;
  wrapTable(tableName: string): string;
  isMySqlFamily(): boolean;
  isPostgres(): boolean;
  isSqlite(): boolean;
  /** Raw connected DB type (may be undefined before connect()); used in DML error messages. */
  getDbType(): IDatabaseType | undefined;
  getDriver(): ISqlDriver | undefined;
  /** The owning EntityManager facade — used to populate `manager` on lifecycle events. */
  getManager(): EntityManager;
  /**
   * The EntityManager's own Logger instance. Extracted engines MUST log
   * user-observable warnings through this (not a Logger of their own) so
   * `jest.spyOn((em as any).logger, "warn")` keeps observing them.
   */
  getLogger(): Logger;
  // ── Live collaborator accessors (read at call time so test-time
  //    reassignment of `em.resolver` etc. is honored by extracted executors) ──
  getResolver(): RelationMetadataResolver;
  getCascadeHandler(): CascadeHandler;
  getInheritanceResolver(): InheritanceResolver;
  getEventEmitter(): EntityEventEmitter;
  getRelationLoader(): RelationLoader;
  getAggregateHandler(): AggregateQueryHandler;
  getDefaultQueryTimeout(): number | undefined;
  /**
   * The query result cache for this EntityManager, created on first use.
   * Returns `undefined` when disabled via `register({ cache: false })`.
   * Call only when a query actually requested caching — creation is lazy.
   */
  getQueryCache(): import("./cache/QueryResultCache").QueryResultCache | undefined;
  /**
   * The query result cache if one already exists (configured at register
   * time, or created by an earlier cached read). Never creates one — write
   * paths use this so uncached workloads pay nothing.
   */
  peekQueryCache(): import("./cache/QueryResultCache").QueryResultCache | undefined;
  /** Warns once (per entity) when cursor pagination runs on a non-sortable PK. */
  warnIfNonSortablePk(entityName: string, pk: ColumnMetadata): void;
  /** Dialect-specific row-lock suffix (FOR UPDATE / FOR SHARE / NOWAIT / SKIP LOCKED). */
  resolveLockSuffix(lock: LockMode): string;
  getSynchronize(): boolean | "safe" | "dry-run";
  /**
   * Normalized synchronize policy. Always reflects the final, defaults-applied
   * shape regardless of whether the user passed a bare value or an options
   * object. Returns mode=false for an attached EM (#294) or unset config.
   */
  getSynchronizePolicy(): SynchronizePolicy;
  getDialect(): SchemaDialect;
  getSchema(): string | undefined;
  getConnection(): { query: (sql: any) => Promise<any> } | undefined;
  executeInTransaction<R>(
    fn: (session: TransactionSessionManager) => Promise<R>,
    existingSession?: TransactionSessionManager,
    readNodeOverride?: ReplicationNodeConfig | null,
    txOptions?: ExecuteTransactionOptions,
  ): Promise<R>;
  executeReadOnly<R>(
    fn: (session: TransactionSessionManager) => Promise<R>,
    options?: {
      existingSession?: TransactionSessionManager;
      readNodeOverride?: ReplicationNodeConfig | null;
      timeout?: number;
    },
  ): Promise<R>;
  beginTrackQuery(): void;
  trackQuery(entityName: string, sql: string, ms: number): void;

  // ── Transaction-engine bridge (used by TransactionRunner) ──────
  /** The connection name this EM uses — read live (tests reassign `em.connectionName`). */
  getConnectionName(): string;
  /**
   * The ambient transaction this EM's work joins: the innermost one on its
   * own connection, or one its `em.transaction({ connectionName })` opened.
   */
  ambientSession(): TransactionSessionManager | undefined;
  /** The active TenantQueryStrategy — read live (tests reassign `em.tenantStrategy`). */
  getTenantStrategy(): TenantQueryStrategy;
  /** Fires a transaction-level lifecycle method on every registered EntitySubscriber. */
  notifyTransactionSubscribers(method: keyof EntitySubscriber<any>): Promise<void>;
  /** Notifies installed plugins before a transaction starts. */
  notifyPluginBeforeTransaction(isolationLevel?: string): void;
  /** Notifies installed plugins after a transaction commits/rolls back. */
  notifyPluginAfterTransaction(committed: boolean): void;
  /** Drops the per-session dirty-entity set once its transaction ends. */
  clearTxDirtyEntities(session: TransactionSessionManager): void;
  /** Warns once per call site when raw SQL bypasses tenant-column scoping. */
  warnIfRawQueryBypassesTenant(): void;
  getReadNode(useMaster?: boolean): ReplicationNodeConfig | null;
  /** Checks a connection to `node` out of the manager's pool for that node. */
  connectToReadNode(
    session: TransactionSessionManager,
    node: ReplicationNodeConfig,
  ): Promise<void>;
  getEntities(): ClazzType<any>[];
  getNameStrategy<T>(clazz: ClazzType<T>): string;
  resolveSelectColumns<T>(select: ISelectOption<T>): string[];
  markDirty(entity: any): void;

  // ── Shared write-path helpers (used by WriteExecutor) ──────
  /** Resolves an entity property key from column metadata (propertyKey ?? name). */
  propKey(col: { propertyKey?: string; name: string }): string;
  /**
   * Applies the column's write transformer / JSON serialization to a raw value.
   * `site` names the operation ("save()") in the bind-guard error message.
   */
  applyWriteTransform(col: ColumnMetadata, rawValue: any, site?: string): any;
  /** Auto-injects the tenant-column value on INSERT under the "tenant_column" strategy. */
  applyTenantColumnOnInsert<T>(entity: ClazzType<T>, item: Partial<T>): void;
  /**
   * Rejects an UPDATE payload naming a tenant other than the active one. No-op
   * wherever `buildTenantWhereClause` emits no predicate.
   */
  assertTenantColumnOnUpdate<T>(entity: ClazzType<T>, item: Partial<T>): void;
  /** Rejects a value of another tenant that a relation, or the property of its key, gives the tenant column. */
  assertSameTenant<T>(entity: ClazzType<T>, source: string, value: unknown): void;
  /** Rejects a rendered SET list that writes the tenant discriminator. */
  assertTenantColumnNotInSetColumns<T>(
    entity: ClazzType<T>,
    setColumns: readonly string[],
  ): void;
  /**
   * The DB column holding the tenant discriminator for this entity, or null
   * when the entity is not tenant-scoped (strategy inactive or
   * `@NonTenantEntity()`). Resolved through the naming strategy.
   */
  resolveTenantColumnName<T>(entity: ClazzType<T>): string | null;
  /** Warns once per entity that a tenant-guarded upsert skipped a foreign row. */
  warnTenantUpsertSuppressed<T>(entity: ClazzType<T>, columnName: string): void;
  /** Returns the set of @ComputedColumn names for an entity. */
  getComputedColumnNames<T>(entity: ClazzType<T>): Set<string>;
  /**
   * The physical columns a read of `entity` selects to hydrate it the way
   * `find()` does: every @Column, the join column of each ManyToOne / owning
   * OneToOne that has no @Column of its own, and every @ComputedColumn.
   * Cached per metadata view like the read path's column plan.
   *
   * `relation`, the node a relation read loads `entity` for, narrows the
   * list to its `select` and the columns the read needs whatever it says.
   */
  getReadColumnNames<T>(
    entity: ClazzType<T>,
    metadata: { name: string; columns: ColumnMetadata[] },
    relation?: RelationTreeNode,
  ): readonly string[];
  /**
   * Validates WHERE-criteria keys against the entity's known property/column
   * set, traversing AND / OR / NOT like the resolver does. `clause` names the
   * argument in the error ("criteria" for delete/softDelete/restore, "where"
   * for updateMany's options.where).
   */
  validateCriteriaKeys<T>(
    metadata: { target?: ClazzType<any>; columns: ColumnMetadata[] },
    criteria: WhereClause<T>,
    entityName: string,
    clause?: "criteria" | "where",
  ): void;
  /** Validates the SET payload of updateMany: known columns only, no combinators. */
  validateUpdateDataKeys<T>(
    metadata: { target?: ClazzType<any>; columns: ColumnMetadata[] },
    data: UpdateData<T>,
    entityName: string,
  ): void;
  /**
   * Applies the `unknownWriteKeys` policy (warn once / throw / ignore) to the
   * payload(s) of save / saveMany / insertMany / insertManyAndReturn / upsert /
   * insertIgnore / batchUpsert. `method` names the caller in the message.
   */
  validateWriteInputKeys<T>(
    entity: ClazzType<T>,
    metadata: { target?: ClazzType<any>; columns: ColumnMetadata[] },
    items: readonly unknown[],
    method: string,
  ): void;
  /** True if the entity has any eager-loaded @ManyToOne/@OneToOne relation. */
  hasEagerRelations<T>(entity: ClazzType<T>): boolean;
  /** True if a registered EntitySubscriber implements the given lifecycle method for the entity. */
  hasSubscriberFor<T>(
    entityClass: new (...args: any[]) => T,
    method: keyof EntitySubscriber<T>,
  ): boolean;
  /** Dispatches a lifecycle event to all registered EntitySubscriber instances. */
  notifySubscribers<T>(
    entityClass: new (...args: any[]) => T,
    method: keyof EntitySubscriber<T>,
    arg?: any,
  ): Promise<void>;

  /**
   * Builds the TypeScript-property → DB-column map for an entity, including
   * `@ManyToOne`/`@OneToOne` FK shadow properties (e.g. `workspaceId` →
   * `workspace_id`). Extracted handlers use this so their WHERE/field
   * resolution matches `findInternal` under a `NamingStrategy`; without it,
   * aggregate()/explain() emit raw camelCase property names verbatim.
   */
  buildPropertyToColumnMap(metadata: {
    target?: ClazzType<any>;
    columns: ColumnMetadata[];
  }): Map<string, string>;

  /**
   * {@link buildPropertyToColumnMap} for a read: for the root of a hierarchy
   * with subclasses it also maps every subclass's properties, so a
   * polymorphic read can filter and order by them.
   */
  buildReadPropertyToColumnMap(metadata: {
    target?: ClazzType<any>;
    columns: ColumnMetadata[];
  }): Map<string, string>;

  /**
   * Tenant-column strategy configuration. Returns null when strategy is not
   * `"tenant_column"`. Used by SchemaRegistrar to auto-inject the tenant column
   * into DDL and by query-building paths to inject WHERE predicates.
   */
  getTenantColumnConfig(): {
    name: string;
    type: "varchar" | "uuid" | "int" | "bigint";
    length?: number;
  } | null;

  /**
   * Schema an entity's table is pinned to — `@Entity({ schema })`, or
   * `@NonTenantEntity()` under a schema-based tenant strategy — or undefined
   * when the table follows the connection default. PostgreSQL only.
   */
  resolveEntitySchema<T>(entity: ClazzType<T>): string | undefined;

  /** Records a pinned schema so `wrapTable()` emits `"schema"."table"` for it. */
  pinTableSchema(tableName: string, schema: string): void;

  /**
   * Builds a `tenant_id = ?` WHERE predicate for the given entity under the
   * `"tenant_column"` strategy, or null when no filter should be applied
   * (strategy inactive, `@NonTenantEntity`, unscoped context, or "public"
   * tenant). Extracted handlers call this to keep read/write paths tenant-
   * symmetric without re-implementing the resolution rules.
   *
   * @param entity             Entity class
   * @param tableAliasOrName   When provided, qualifies the column (for JOINs).
   */
  buildTenantWhereClause<T>(
    entity: ClazzType<T>,
    tableAliasOrName?: string,
    tenantTable?: "auto" | "root",
  ): import("sql-template-tag").Sql | null;

  // For RelationLoader
  findInternal<T>(
    entity: ClazzType<T>,
    opt: FindOption<T>,
    session?: TransactionSessionManager,
  ): Promise<EntityResult<T>>;
  findOneInternal<T>(
    entity: ClazzType<T>,
    opt: FindOption<T>,
    session?: TransactionSessionManager,
  ): Promise<T | null>;

  /** The statement find() would run for these options, unexecuted. */
  buildFindStatement<T>(
    entity: ClazzType<T>,
    opt: FindOption<T>,
  ): import("sql-template-tag").Sql;

  // For CascadeHandler
  save<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
  ): Promise<InstanceType<ClazzType<T>>>;
  saveWithSession<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    session: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>>;
  /**
   * Links `ownerId` to `relatedId` through the `@ManyToMany` named
   * `propertyKey`, in `session` when given; an existing link is left as it
   * is. The save cascade links a collection's rows with it.
   */
  linkManyToMany<T>(
    entity: ClazzType<T>,
    ownerId: unknown,
    propertyKey: string,
    relatedId: unknown,
    session: TransactionSessionManager | undefined,
  ): Promise<{ affected: number }>;
  find<T>(
    entity: ClazzType<T>,
    findOption: FindOption<T>,
  ): Promise<T[]>;
  findOne<T>(
    entity: ClazzType<T>,
    findOption: FindOption<T>,
  ): Promise<T | null>;
  findAndCount<T>(
    entity: ClazzType<T>,
    findOption: FindOption<T>,
  ): Promise<[T[], number]>;
  delete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult>;
  softDelete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult>;
  restore<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult>;
}
