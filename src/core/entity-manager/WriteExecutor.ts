import { randomUUID } from "node:crypto";
import { ClazzType, Logger, resolveEntityGlobs, generateUUIDv7 } from "../../utils";
import { ColumnMetadata, EntityScannerMetadata } from "../../scanner";
import { ISqlDriver } from "../../dialects/SqlDriver";
import { TransactionSessionManager } from "../../dialects/TransactionSessionManager";
import { FindOption, LockMode, UpdateData, UpdateManyOptions, WhereClause } from "../../dialects/FindOption";
import { resolveWhereClause } from "../WhereResolver";
import sql, { Sql, join, raw, isSqlFragment, type RawValue } from "../../utils/sqlTag";
import { DeleteResult } from "../../types/DeleteResult";
import { Conditions } from "../Conditions";
import { statedRelation } from "../LazyLoader";
import { ResultTransformerFactory } from "../ResultTransformerFactory";
import { shapeSingleTableRows } from "../SingleTableRows";
import { EntityValidator } from "../EntityValidator";
import {
  EntityEventEmitter,
  EntityEventType,
  EntityEventListener,
} from "../EntityEventEmitter";
import { EntityMetadataNotFoundError } from "../../errors/EntityMetadataNotFoundError";
import { EntityNotFoundError } from "../../errors/EntityNotFoundError";
import { InvalidQueryError } from "../../errors/InvalidQueryError";
import { keyIn, assertCompositeKey, pickCompositeKey } from "./CompositeKey";
import { OptimisticLockError } from "../../errors/OptimisticLockError";
import { PrimaryKeyNotFoundError } from "../../errors/PrimaryKeyNotFoundError";
import { DeleteWithoutConditionsError } from "../../errors/DeleteWithoutConditionsError";
import {
  EntitySubscriber,
  InsertEvent,
  UpdateEvent,
  DeleteEvent,
} from "../EntitySubscriber";
import { EntityManagerInternals } from "../EntityManagerInternals";
import {
  RelationMetadataResolver,
  isCompositeJoin,
  type ForeignKeyRelation,
} from "../RelationMetadataResolver";
import { CascadeHandler } from "../CascadeHandler";
import { runInSession } from "../../decorators/Transactional";
import { declaredUniqueKeys, uniqueKeyOutsideTarget } from "./upsertUniqueKeys";
import type { InheritanceStrategy } from "../../decorators/Inheritance";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { DefaultNamingStrategy, NamingStrategy } from "../generators/NamingStrategy";
import { InheritanceResolver } from "../InheritanceResolver";
import { isTpcPolymorphicRoot, resolveTpcTables } from "../TpcUnionSource";
import {
  joinedChildJoinColumns,
  joinedKeyCondition,
  joinedRootColumns,
  redeclaresRootJoinColumn,
} from "../JoinedChildSource";
import { columnMetadataRead, hasCustomRead } from "../ColumnReadTransform";
import { isTemporalColumnType } from "../TemporalColumnTransformer";
import {
  relationKeyOf,
  carriedKeyValue,
  convertsOnReadOnly,
  declaredKeyProperty,
  storedKeyValue,
} from "../relationKeys";
import { rowClassOf, rowRunsOf, type RowRun } from "../rowClass";
import { assertScalarBindValue } from "../BindValueGuard";
import { assertKnownColumn, buildColumnNameScope, type IdentifierClause } from "../ColumnNameValidator";
import { createDialectExpression } from "../../dialects/DialectExpression";
import { UpdateQueryBuilder } from "../UpdateQueryBuilder";
import {
  DmlSqlBuilder,
  type InsertConflictAction,
  type InsertRows,
  type UpsertManagedAssignments,
} from "./DmlSqlBuilder";
import type {
  ConflictAction,
  InsertBuilderSpec,
  InsertSelectSource,
  InsertValues,
} from "../InsertQueryBuilder";
import {
  isDeadlockError,
  isTemplateStringsArray,
} from "./internal-utils";
import {
  bindParam,
  bindParams,
  fieldsOf,
  okPacket,
  resultRows,
  sqliteRunResult,
  whereByProps,
  type DriverExecResult,
  type DriverRow,
  type EntityFields,
} from "./entity-access";
import { restoreOnRollback } from "./rollback-restore";
import { takesOwnTable } from "./own-table";
import { refuseDowngradedInsertErrors } from "./ignoredInsertErrors";
import { withRelationJoinColumns } from "../PropertyColumnMap";
import { renderDefaultValue } from "../../dialects/columnDefault";

/**
 * Primary keys bound per `IN (...)` list when a TPT delete or criteria update
 * writes the rows it matched — well under every dialect's bind-parameter
 * limit.
 */
const TPT_KEY_CHUNK = 1000;

/**
 * Bind parameters one batched UPDATE of saveMany() may carry, under every
 * dialect's limit (SQLite 32,766, PostgreSQL and MySQL 65,535).
 */
const BATCH_UPDATE_PARAM_BUDGET = 30_000;
/**
 * Rows one batched UPDATE writes at most. Each row scans its column's
 * `CASE` branches, so the statement's cost grows with the square of its rows.
 */
const BATCH_UPDATE_MAX_ROWS = 500;

/**
 * A key value as a Map key: an item may hold `5` where the database hands
 * back `"5"` or `5n`.
 */
function batchKey(value: unknown): string {
  return String(value);
}

/** The value of a key column as a statement binds it; a raw `sql` fragment is spliced as written. */
function keyParam(col: ColumnMetadata, value: unknown): unknown {
  return isSqlFragment(value) ? value : storedKeyValue(col, value);
}

/**
 * Whether the generated key `stored`, which reads give as `read`, goes onto
 * its item only after the cascade. A `from` transformer alone cannot be
 * undone, so a cascaded row that holds the item would store the converted key.
 */
function keyWaitsForCascade(pk: ColumnMetadata, stored: unknown, read: unknown): boolean {
  if (!convertsOnReadOnly(pk)) return false;
  return typeof read === "object" || String(read) !== String(stored);
}

/** `key`, by property, as a where clause. There a bare `sql` fragment is a whole condition, not a value. */
function whereKey<T>(key: Record<string, unknown>): WhereClause<T> {
  const where: Record<string, unknown> = {};
  for (const [prop, value] of Object.entries(key)) where[prop] = isSqlFragment(value) ? { eq: value } : value;
  return whereByProps<T>(where);
}

/**
 * The property an item states column `part` of a relation's key under when it
 * names no related entity: `keyProperty` (`${relation}Id`) or the configured
 * `fkProperty`, and the column's own name for a key over several columns.
 */
function shadowField(rel: ForeignKeyRelation, itemFields: EntityFields, part: number): string {
  if (isCompositeJoin(rel)) return rel.joinColumns[part].name;
  return itemFields[rel.keyProperty] === undefined && rel.fkProperty ? rel.fkProperty : rel.keyProperty;
}

/**
 * Whether a row holds `null` for `rel` beside its whole key, which it has
 * under `properties` (see {@link WriteExecutor.keyPropertiesOf}). A bulk write
 * then takes the relation as not given, for every column of the key: one that
 * no `@Column` declares would lose its value otherwise, and the key would be
 * stored in part. A read leaves the whole key there; a row with only part of
 * it says to clear the relation. Shared columns and the tenant column do not
 * count.
 */
function isEmptyBesideKey(rel: ForeignKeyRelation, itemFields: EntityFields, properties: readonly string[]): boolean {
  return (
    properties.length > 0 &&
    properties.every((property) => itemFields[property] !== undefined && itemFields[property] !== null) &&
    statedRelation(itemFields, rel.propertyKey) === null
  );
}

/** The value a row holds under `property`, which may be a declared column, as a statement binds it. */
function carriedParam(rel: ForeignKeyRelation, property: string, value: unknown): unknown {
  if (!rel.toStored || value === undefined || value === null || isSqlFragment(value)) return value;
  return rel.toStored(property, value);
}

/**
 * The tables a criteria write on a JOINED (table-per-type) hierarchy spans.
 * Its rows are split: the root table holds the shared key and every
 * inherited column, each subclass table the key and its own columns. The
 * key read runs against `tpt_child INNER JOIN tpt_root` for a child and
 * against `tpt_root` alone for a root.
 */
interface JoinedWriteScope {
  rootMeta: EntityScannerMetadata;
  /** The columns of the shared key. */
  key: ColumnMetadata[];
  /** The subclass tables the write reaches: a child's own, or every one a root has. */
  childTables: string[];
  /** The columns the root table holds besides the shared key. */
  rootColumns: ReadonlySet<string>;
  /** A column qualified with the alias of the table that holds it. */
  qualify: (column: string) => string;
  /** The FROM clause of the key read. */
  from: Sql;
}

/** One SET assignment of a criteria update, with the DB column it writes. */
interface SetEntry {
  column: string;
  clause: Sql;
}

/**
 * A relation's FK column appended to a multi-row INSERT's column list, paired
 * with the relation needed to resolve each row's value. A key over several
 * columns has one binding per column.
 */
interface FkColumnBinding {
  joinColumn: string;
  relMeta: ForeignKeyRelation;
  /** Position of `joinColumn` in the relation's key (see {@link fkParts}). */
  part: number;
  /** Where a row holds the relation's key (see {@link WriteExecutor.keyPropertiesOf}). */
  keyProperties?: readonly string[];
  /**
   * Position of the join column among the declared columns when a `@Column`
   * declares it: the relation's key replaces the column's value. Absent for
   * a join column named after the declared ones.
   */
  declaredAt?: number;
  /**
   * Set for the tenant column, which the declared columns write: refuses a
   * key of another tenant.
   */
  assertTenant?: (key: unknown) => void;
  /**
   * The other relations whose key holds the same undeclared join column. The
   * statement names the column once, and its value comes from whichever
   * relation states one (see {@link WriteExecutor.fkBindingValue}).
   */
  alsoHeldBy?: Array<Pick<FkColumnBinding, "relMeta" | "part" | "keyProperties">>;
}

/**
 * `bindings` with each undeclared join column bound once: a column that
 * several relations hold (a `tenant_id` in two keys) joins the first
 * relation's binding as {@link FkColumnBinding.alsoHeldBy}. A declared
 * column is named once by the declared columns already, so its bindings stay.
 */
function mergeSharedFkBindings(bindings: FkColumnBinding[]): FkColumnBinding[] {
  const byColumn = new Map<string, FkColumnBinding>();
  const merged: FkColumnBinding[] = [];
  for (const binding of bindings) {
    if (binding.declaredAt !== undefined) {
      merged.push(binding);
      continue;
    }
    const first = byColumn.get(binding.joinColumn);
    if (first) {
      (first.alsoHeldBy ??= []).push({
        relMeta: binding.relMeta,
        part: binding.part,
        keyProperties: binding.keyProperties,
      });
      continue;
    }
    byColumn.set(binding.joinColumn, binding);
    merged.push(binding);
  }
  return merged;
}

function totalOf(counts: readonly number[]): number {
  return counts.reduce((total, count) => total + count, 0);
}

/**
 * Each column of a relation's foreign key with its position in the key: one
 * entry for a single-column key, one per column for a key over several
 * columns. The write paths bind a relation's key column by column through
 * these, and {@link WriteExecutor.resolveFkValue} takes the position.
 */
function fkParts(rel: ForeignKeyRelation): { joinColumn: string; part: number }[] {
  if (!rel.joinColumns?.length) return [{ joinColumn: rel.joinColumn, part: 0 }];
  return rel.joinColumns.map((ref, part) => ({ joinColumn: ref.name, part }));
}

/**
 * The discriminator a SINGLE_TABLE or JOINED-root INSERT writes on every row,
 * whatever the row says — the value save() writes too.
 */
interface DiscriminatorBinding {
  columnName: string;
  value: string;
  /**
   * Position of the discriminator among the declared columns when the row's
   * column list already names it (a root declaring it as a `@Column`); its
   * value is overwritten there. Absent when it is named after them.
   */
  declaredAt?: number;
}

/**
 * Per-call state shared by the saveInternal helper methods — built once at the
 * top of the transaction closure and threaded through the INSERT/UPDATE
 * helpers instead of a long positional parameter list.
 */
interface SaveOperation<T> {
  entity: ClazzType<T>;
  item: Partial<T>;
  metadata: EntityScannerMetadata;
  session: TransactionSessionManager;
  /** {@link fieldsOf} view over `item`, hoisted once per call. */
  itemFields: EntityFields;
  pkColumns: ColumnMetadata[];
  /** First PK column (composite PKs keep the full list in `pkColumns`). */
  pk: ColumnMetadata;
  hasAutoIncrementPk: boolean;
  /** The PK value present on `item` at entry (undefined on generated INSERTs). */
  primaryKeyValue: unknown;
  /** INSERT: the key columns that are a relation's join column, with the key it gave. */
  relatedKey: Map<ColumnMetadata, unknown>;
  buildPkWhere: () => Sql[];
  buildPkFindWhere: (pkValues?: DriverRow) => WhereClause<T>;
}

/** Column/value lists staged for the single-row INSERT of saveInternal. */
interface InsertValuePlan {
  /** Metadata of the columns taken from `item` (parallel to the head of `columns`). */
  insertableColumns: ColumnMetadata[];
  /** Wrapped column identifiers; may grow beyond `insertableColumns` (discriminator, FK). */
  columns: Sql[];
  /** Bound values, parallel to `columns`. */
  values: RawValue[];
  /** DB names of the columns appended past `insertableColumns`, in order. */
  appended: string[];
}

/** SET clauses staged for the UPDATE path of saveInternal. */
interface UpdateSetPlan {
  /** Metadata of the columns taken from `item` (parallel to the head of `updateMap`). */
  updatableColumns: ColumnMetadata[];
  /** SET clauses; may grow beyond `updatableColumns` (@UpdateTimestamp, FK, @Version). */
  updateMap: Sql[];
  /** DB names of the columns set past `updatableColumns`, in order. */
  appended: string[];
  /** DB column name of the @Version column, when the entity declares one. */
  versionColName: string | null;
  /**
   * The SET clauses of `updateMap` as column/value pairs, in the same order:
   * the batched UPDATE of saveMany() combines them per column.
   */
  assignments: { column: string; value: unknown }[];
}

/**
 * The predicate an upsert's conflict branch is guarded with, plus the bare
 * table reference MySQL's per-assignment `IF()` form needs.
 */
export interface UpsertConflictGuard {
  /** Reads the row already stored, e.g. `"table"."tenant_id" = ?`. */
  predicate: Sql;
  /** Wrapped bare table name (never schema-qualified). */
  tableRef: string;
}

/**
 * How a MySQL-family `executeAndReturn()` finds its row again — see
 * `planBuilderReadBack()`.
 */
interface BuilderReadBack<T> {
  /** The spec to execute: the caller's, plus the `LAST_INSERT_ID()` probe. */
  spec: InsertBuilderSpec<T>;
  /** The auto-increment key reported as the insert id, or null. */
  autoPk: ColumnMetadata | null;
  /** The properties the row is read back by, for diagnostics. */
  keyProperties: string[];
}

/** The tenant part of an {@link UpsertConflictGuard}. */
export interface UpsertTenantGuard extends UpsertConflictGuard {
  /** Resolved tenant column name, for diagnostics. */
  columnName: string;
}

/**
 * Everything an upsert's conflict branch is guarded by: the stored row must
 * belong to the current tenant and, for a SINGLE_TABLE child, be a row of
 * that subtype.
 */
interface UpsertGuards {
  /** Every applicable predicate ANDed, or null when none applies. */
  combined: UpsertConflictGuard | null;
  tenant: UpsertTenantGuard | null;
  /** The discriminator a SINGLE_TABLE child's stored row must carry. */
  subtype: { columnName: string; value: string } | null;
}

/** Column lists staged for an INSERT ... ON CONFLICT statement. */
interface UpsertPlan {
  /** Metadata of the columns the INSERT names, in statement order. */
  insertableColumns: ColumnMetadata[];
  /** `@ManyToOne` join columns no `@Column` declares, named after `insertableColumns`. */
  fkColumns: FkColumnBinding[];
  /** Wrapped table identifier. */
  tableName: string;
  /** Wrapped identifiers of `insertableColumns`, then of `fkColumns`. */
  wrappedColumns: string[];
  /** Wrapped identifiers of the conflict target. */
  wrappedConflict: string[];
  /**
   * Wrapped identifiers of the caller's columns the DO UPDATE writes — the
   * primary key, conflict targets, the tenant discriminator and the managed
   * columns excluded. Empty means nothing of the caller's is written on
   * conflict: DO NOTHING, or only the soft-delete revive when `managed.reset`
   * is set.
   */
  wrappedUpdate: string[];
  /** Unwrapped names of the conflict target, in statement order. */
  conflictNames: string[];
  /** Written on INSERT, never on conflict; named last unless declared. */
  discriminator: DiscriminatorBinding | null;
  /** The `@UpdateTimestamp` / `@Version` / `@DeletedAt` assignments that ride along with `wrappedUpdate`. */
  managed: UpsertManagedAssignments;
}

/**
 * Executes all write operations (INSERT / UPDATE / DELETE / UPSERT) for
 * EntityManager. Holds no schema state — reads dialect/identifier/helper
 * services from {@link EntityManagerInternals} and its injected collaborators.
 *
 * @internal Package-internal — not a public API.
 */
export class WriteExecutor {
  private readonly dmlSqlBuilder: DmlSqlBuilder;
  /** Entity classes already warned that upsert ignores a stated `@Version`. */
  private readonly upsertVersionWarnedEntities = new Set<Function>();
  /** SINGLE_TABLE children already warned that upsert skipped a sibling's row. */
  private readonly upsertSubtypeWarnedEntities = new Set<Function>();
  /** Entity classes already warned that MySQL / MariaDB check every unique key. */
  private readonly conflictTargetWarnedEntities = new Set<Function>();

  /** The entities {@link warnUnreportedKey} has warned about. */
  private readonly warnedUnreportedKeys = new WeakSet<ClazzType<any>>();

  constructor(private readonly ctx: EntityManagerInternals) {
    this.dmlSqlBuilder = new DmlSqlBuilder(ctx);
  }

  /** Narrowable view of the connected driver (mirrors EntityManager's field). */
  private get driver(): ISqlDriver | undefined {
    return this.ctx.getDriver();
  }

  // Collaborators are read live from the ctx so that test-time reassignment of
  // `em.resolver` / `em.eventEmitter` (etc.) is reflected here too.
  private get resolver(): RelationMetadataResolver {
    return this.ctx.getResolver();
  }
  private get cascadeHandler(): CascadeHandler {
    return this.ctx.getCascadeHandler();
  }
  /**
   * `RETURNING *` rows in the shape a read of `entity` gives them: a
   * SINGLE_TABLE row carries the discriminator and every sibling subtype's
   * columns, which an instance of `entity` does not hold.
   */
  private returnedRows<R extends Record<string, any>>(entity: ClazzType<any>, rows: R[]): R[] {
    return shapeSingleTableRows(
      { inheritanceResolver: this.inheritanceResolver, resolver: this.resolver },
      entity,
      rows,
    );
  }

  private get inheritanceResolver(): InheritanceResolver {
    return this.ctx.getInheritanceResolver();
  }
  private get eventEmitter(): EntityEventEmitter {
    return this.ctx.getEventEmitter();
  }

  /**
   * How many rows a DML statement touched.
   *
   * The MySQL family reports it on the OK packet; PostgreSQL and SQLite
   * expose `rowCount`. Twelve write paths carried this same two-branch read,
   * so it lives here once. `fallback` is what an unreadable result counts as
   * — 0 everywhere except the bulk INSERT, which knows how many rows it sent.
   */
  private affectedCount(
    queryResult: DriverExecResult | undefined,
    fallback = 0,
  ): number {
    if (this.ctx.isMySqlFamily()) {
      return okPacket(queryResult)?.affectedRows ?? fallback;
    }
    return queryResult?.rowCount ?? fallback;
  }

  /**
   * The physical tables a criteria write on `entity` runs against. A
   * TABLE_PER_CLASS root owns no rows of its own — its hierarchy lives in
   * one table per concrete class — so a root-targeted delete/update/soft
   * delete/restore runs the same statement once per concrete table and sums
   * the affected counts, matching the rows find() reads through UNION ALL.
   * Every other entity writes its single table.
   */
  private resolveWriteTables<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
  ): string[] {
    if (!isTpcPolymorphicRoot(this.inheritanceResolver, entity)) {
      return [metadata.name];
    }
    return resolveTpcTables(
      { inheritanceResolver: this.inheritanceResolver, resolver: this.resolver },
      entity,
    ).map((t) => t.tableName);
  }

  /**
   * Rejects ORDER BY / LIMIT on a write that spans a TABLE_PER_CLASS
   * hierarchy: a limit applies per statement, so "the first N rows of the
   * root" has no single-statement meaning across the concrete tables.
   */
  private assertTpcWriteHasNoLimit<T>(
    entity: ClazzType<T>,
    tables: string[],
    orderBySql: Sql | undefined,
    limit: number | undefined,
    site: string,
  ): void {
    if (tables.length > 1 && (orderBySql !== undefined || limit !== undefined)) {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `${site} with orderBy/limit on TABLE_PER_CLASS root "${entity.name}" is not supported: the write runs once per concrete table, so a limit cannot be applied across the hierarchy.`,
        `Run the limited update on a concrete subclass, or drop orderBy/limit to update every matching row across the hierarchy.`,
      );
    }
  }

  /**
   * Runs `buildSql(table)` against each table and sums the affected rows,
   * tracking each statement under `entity`'s name.
   */
  private async executePerTable<T>(
    entity: ClazzType<T>,
    tables: string[],
    buildSql: (tableName: string) => Sql,
    session: TransactionSessionManager,
  ): Promise<number> {
    let affected = 0;
    for (const tableName of tables) {
      const statement = buildSql(tableName);
      const start = Date.now();
      this.ctx.beginTrackQuery();
      const queryResult = (await session.query(statement)) as DriverExecResult;
      this.ctx.trackQuery(
        entity.name,
        statement.text ?? String(statement),
        Date.now() - start,
      );
      affected += this.affectedCount(queryResult);
    }
    return affected;
  }

  /**
   * The WHERE clauses a criteria-based write resolves to.
   *
   * #372: write criteria accept find-style operator objects
   * ({ between: [a, b] }, { gt }, { lte }, ...), arrays (IN) and null
   * (IS NULL) — delete / softDelete / restore / updateMany all go through
   * this one resolver, the same one the read paths use.
   */
  private resolveCriteriaWhere<T>(
    criteria: WhereClause<T>,
    propertyToColumn: Map<string, string>,
  ): Sql[] {
    return resolveWhereClause(criteria, {
      wrapColumn: (n) => this.ctx.wrap(n),
      dialect: this.ctx.getDialect(),
      dialectExpression: createDialectExpression(this.ctx.getDialect()),
      propertyToColumn,
    });
  }

  /**
   * Rejects criteria that resolve to no predicate — `{}`, `{ id: undefined }`,
   * `{ OR: [] }` — before a criteria-based write runs any hook, event,
   * subscriber or cascade read.
   *
   * The builders repeat the check after resolving (delete, updateMany,
   * softDelete, restore), but by then delete() had already fired
   * beforeDelete and let the O2M cascade SELECT every parent and DELETE their
   * children; the transaction rolled the rows back, not the listeners. Resolving
   * here also surfaces an InvalidQueryError from the resolver (an undefined
   * operand, an empty OR branch) at the same point.
   */
  private assertCriteriaHasPredicate<T>(
    metadata: EntityScannerMetadata,
    criteria: WhereClause<T>,
    operation: string,
  ): void {
    const predicates = this.resolveCriteriaWhere(
      criteria,
      this.ctx.buildPropertyToColumnMap(metadata),
    );
    if (predicates.length === 0) {
      throw new DeleteWithoutConditionsError(operation);
    }
  }

  /**
   * The discriminator predicate that keeps a criteria-based write on one STI
   * subtype's rows, or null when the entity is not an STI child. Every bulk
   * write narrows this way so it can never touch siblings sharing the table.
   */
  private stiDiscriminatorClause<T>(
    entity: ClazzType<T>,
    strategy?: InheritanceStrategy | null,
  ): Sql | null {
    // A caller that already read the strategy passes it in, so the common
    // case (no inheritance at all) costs no extra metadata read.
    if (strategy !== undefined && strategy !== "SINGLE_TABLE") return null;
    const disc =
      this.inheritanceResolver.getSingleTableChildDiscriminator(entity);
    return disc
      ? Conditions.equals(this.ctx.wrap(disc.columnName), disc.value)
      : null;
  }

  async save<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
  ): Promise<InstanceType<ClazzType<T>>> {
    return this.saveInternal(entity, item);
  }

  async saveInternal<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    existingSession?: TransactionSessionManager,
    callerMethod = "save",
  ): Promise<InstanceType<ClazzType<T>>> {
    entity = rowClassOf(entity, item);
    const metadata = this.resolver.resolveEntityMetadata(entity);

    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    // Unknown-key policy first: it must see the payload as the caller passed
    // it, before the cascade and tenant steps below add their own keys.
    this.ctx.validateWriteInputKeys(entity, metadata, [item], callerMethod);

    // Validation
    EntityValidator.validate(entity, item);

    return this.ctx.executeInTransaction(
      (session) =>
        restoreOnRollback(session, [item], () =>
          this.saveInSession(entity, item, metadata, session),
        ),
      existingSession,
    );
  }

  /**
   * The body of {@link saveInternal}, on the transaction it runs in: the
   * ManyToOne cascade, then the INSERT or the UPDATE of `item`.
   */
  private async saveInSession<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    metadata: EntityScannerMetadata,
    session: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>> {
    // Cascade: save the parent entity of any ManyToOne relation first.
    // Same session-escape shape as the delete path (#414): the handler
    // saves through the public ctx.save, so publish this session via ALS
    // for it to join — otherwise the parent commits in its own transaction
    // (and nested-BEGINs SQLite when saveInternal runs under an existing
    // session, e.g. the saveMany fallback or an O2M cascade child). Without
    // a cascading relation nothing saves through it, so the session is not
    // published.
    const cascadeReferenced = () =>
      this.cascadeHandler.cascadeSaveManyToOne(entity, item);
    await (this.cascadeHandler.savesReferencedRows(entity)
      ? runInSession(session, cascadeReferenced)
      : cascadeReferenced());

    const op = this.saveOperation(entity, item, metadata, session);
    const {
      itemFields,
      pkColumns,
      hasAutoIncrementPk,
      primaryKeyValue,
      buildPkWhere,
      buildPkFindWhere,
    } = op;

    // INSERT or UPDATE. A key the database generates decides by its
    // presence: the caller cannot have one for a row that is not there. A key
    // the caller chooses — an assigned or composite key, or a value given for
    // a client-generated uuid — says nothing about whether the row exists, so
    // the table is asked.
    const hasCompleteKey =
      pkColumns.length > 0 &&
      pkColumns.every((col: ColumnMetadata) => {
        const value = itemFields[this.ctx.propKey(col)];
        return value !== undefined && value !== null;
      });
    let isInsert: boolean;
    if (hasAutoIncrementPk) {
      isInsert = !primaryKeyValue;
    } else if (!hasCompleteKey) {
      isInsert = true;
    } else {
      const probe = await session.query(
        sql`SELECT 1 AS "probe" FROM ${raw(this.ctx.wrapTable(metadata.name))} WHERE ${join(buildPkWhere(), " AND ")} LIMIT 1`,
      );
      isInsert = resultRows(probe).length === 0;
    }

    if (isInsert) {
      await this.cascadeHandler.runHooks(entity, item, "beforeInsert");
      await this.eventEmitter.emit("beforeInsert", { entity, data: item });
      await this.ctx.notifySubscribers(entity, "beforeInsert", {
        entity: item,
        manager: this.ctx.getManager(),
      } as InsertEvent<T>);

      this.ctx.applyTenantColumnOnInsert(entity, item);

      const plan = this.buildInsertValuePlan(op);
      const { insertableColumns, columns, values } = plan;

      const saveInheritanceStrategy = this.inheritanceResolver.getStrategy(entity);
      this.applyInsertDiscriminator(op, plan, saveInheritanceStrategy);
      this.applyInsertFkColumns(op, plan);

      // PostgreSQL (all versions), MariaDB 10.5+: INSERT ... RETURNING *
      const useReturning = this.supportsInsertReturning();

      // TPT child: INSERT into parent first → INSERT into child (sharing the same PK)
      if (saveInheritanceStrategy === "JOINED" && this.inheritanceResolver.isChildEntity(entity)) {
        const tpt = await this.insertTptChild(op, plan, useReturning);
        if (tpt) return tpt.result;
      }

      const returningSql = useReturning
        ? raw(` RETURNING *`)
        : raw("");

      // With every column omitted (all values undefined), `() VALUES ()` is
      // only valid on the MySQL family — PostgreSQL/SQLite need DEFAULT VALUES.
      const insertSql =
        columns.length > 0
          ? sql`
                      INSERT INTO ${raw(this.ctx.wrapTable(metadata.name))}
                      (${join(columns, ", ")})
                      VALUES (${join(values, ", ")})${returningSql}
                  `
          : sql`INSERT INTO ${raw(this.ctx.wrapTable(metadata.name))} ${raw(
              this.ctx.isMySqlFamily() ? "() VALUES ()" : "DEFAULT VALUES",
            )}${returningSql}`;
      const saveQueryStart = Date.now();
      this.ctx.beginTrackQuery();
      const queryResult = (await session.query<T>(
        insertSql,
      )) as DriverExecResult;
      this.ctx.trackQuery(
        entity.name,
        insertSql.text ?? String(insertSql),
        Date.now() - saveQueryStart,
      );

      return this.resolveInsertResult(op, queryResult, useReturning);
    }

    // UPDATE path
    //
    // Under the "tenant_column" strategy the UPDATE has to carry the tenant
    // predicate the read paths carry, or a PK from another tenant is enough
    // to rewrite that tenant's row. Resolved before anything fires so
    // `tenantOnMissingContext: "throw"` rejects a context-less save the way
    // it rejects a context-less updateMany.
    // A JOINED child's UPDATE applies the predicate to the root table,
    // which holds the column, so it is named directly.
    const tenantWhere = this.ctx.buildTenantWhereClause(
      entity,
      undefined,
      "root",
    );
    const tenantColumnName = tenantWhere
      ? this.ctx.resolveTenantColumnName(entity)
      : null;
    // A SINGLE_TABLE child shares its table — and key space — with its
    // siblings: the primary key alone would rewrite a sibling's row.
    const updateInheritanceStrategy = this.inheritanceResolver.getStrategy(entity);
    const subtypeWhere = this.stiDiscriminatorClause(
      entity,
      updateInheritanceStrategy,
    );

    // Pre-read the database state when any subscriber wants it (for diff
    // audits, change-detection cache invalidation, etc.). Skipping the
    // SELECT when no subscriber listens keeps the cost of save() unchanged
    // for entities that don't opt in.
    const wantsDatabaseEntity =
      this.ctx.hasSubscriberFor(entity, "beforeUpdate") ||
      this.ctx.hasSubscriberFor(entity, "afterUpdate");
    const databaseEntity: T | null = wantsDatabaseEntity
      ? await this.storedRow(entity, { where: buildPkFindWhere() }, session)
      : null;

    await this.cascadeHandler.runHooks(entity, item, "beforeUpdate");
    await this.eventEmitter.emit("beforeUpdate", { entity, data: item });
    await this.ctx.notifySubscribers(entity, "beforeUpdate", {
      entity: item,
      databaseEntity,
      manager: this.ctx.getManager(),
    } as UpdateEvent<T>);

    this.ctx.assertTenantColumnOnUpdate(entity, item);

    const updatePlan = this.buildUpdateSetPlan(op, tenantColumnName);
    const { updateMap, versionColName } = updatePlan;

    const pkWhereClauses = buildPkWhere();
    if (tenantWhere) {
      pkWhereClauses.push(tenantWhere);
    }
    if (subtypeWhere) {
      pkWhereClauses.push(subtypeWhere);
    }

    // @Version: Optimistic Locking
    // `versionColName` is the DB column name (applyNamingStrategyToEntities
    // rewrites the @Version token to the resolved column name), so read the
    // current value through the matching column's property key — not the
    // column name — otherwise the stale-version WHERE guard is silently
    // dropped whenever the property and column names differ.
    const versionColumn = versionColName
      ? metadata.columns.find(
          (c: ColumnMetadata) => c.name === versionColName,
        )
      : undefined;
    const currentVersion = versionColumn
      ? itemFields[this.ctx.propKey(versionColumn)]
      : undefined;
    if (versionColName) {
      updateMap.push(
        sql`${raw(this.ctx.wrap(versionColName))} = ${raw(this.ctx.wrap(versionColName))} + 1`,
      );
      updatePlan.appended.push(versionColName);
      if (currentVersion !== undefined && currentVersion !== null) {
        pkWhereClauses.push(
          sql`${raw(this.ctx.wrap(versionColName))} = ${bindParam(currentVersion)}`,
        );
      }
    }

    const useReturningForUpdate = typeof this.driver?.supportsReturning === "function" && this.driver.supportsReturning();
    let updateReturnedRow: DriverRow | null = null;

    // TPT child: UPDATE the parent and child tables separately
    if (
      updateInheritanceStrategy === "JOINED" &&
      this.inheritanceResolver.isChildEntity(entity) &&
      updateMap.length > 0
    ) {
      const tpt = await this.updateTptChild(
        op,
        updatePlan,
        pkWhereClauses,
        currentVersion,
        databaseEntity,
        tenantWhere,
      );
      if (tpt) return tpt.result;
    }

    if (updateMap.length > 0) {
      updateReturnedRow = await this.executeSingleTableUpdate(
        op,
        updateMap,
        pkWhereClauses,
        versionColName,
        currentVersion,
        useReturningForUpdate,
        tenantWhere,
        subtypeWhere,
      );
    }

    await this.completeUpdate(op, databaseEntity);

    if (updateReturnedRow && !this.ctx.hasEagerRelations(entity)) {
      // #369: same column→property mapping as the INSERT RETURNING path.
      return ResultTransformerFactory.create().toEntity(entity, {
        results: this.returnedRows(entity, [updateReturnedRow]),
        fields: [],
      }) as T;
    }

    return (await this.storedRow(entity, { where: buildPkFindWhere() }, session)) as T;
  }

  /**
   * The rows of `entity` that `option` matches, for a read of what a write
   * stored or is about to change. A read of a TABLE_PER_CLASS root spans the
   * tables of its subclasses, whose keys are their own, so a subclass row
   * with the key of the written one is left out.
   */
  private async storedRows<T>(
    entity: ClazzType<T>,
    option: FindOption<T>,
    session: TransactionSessionManager,
  ): Promise<T[]> {
    const spansTables = isTpcPolymorphicRoot(this.inheritanceResolver, entity);
    const found = await this.ctx.findInternal(
      entity,
      { ...option, take: undefined, limit: spansTables ? undefined : option.take },
      session,
    );
    const rows = (Array.isArray(found) ? found : found ? [found] : []) as T[];
    if (!spansTables) return rows;
    const own = rows.filter((row) => rowClassOf(entity, row) === entity);
    return option.take === undefined ? own : own.slice(0, option.take);
  }

  /** The first of {@link storedRows}. */
  private async storedRow<T>(
    entity: ClazzType<T>,
    option: FindOption<T>,
    session: TransactionSessionManager,
  ): Promise<T | null> {
    if (!isTpcPolymorphicRoot(this.inheritanceResolver, entity)) {
      return (await this.ctx.findOneInternal(entity, option, session)) as T | null;
    }
    return (await this.storedRows(entity, option, session))[0] ?? null;
  }

  /**
   * What a save of `item` works from: its key columns and values, and the
   * key predicates its statements and read-back use. Read after the
   * ManyToOne cascade, which may write a shadow key onto `item`.
   */
  private saveOperation<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    metadata: EntityScannerMetadata,
    session: TransactionSessionManager,
  ): SaveOperation<T> {
    const pkColumns = metadata.columns.filter(
      (column: ColumnMetadata) => column.options?.primary,
    );
    const pk = pkColumns[0];

    const hasAutoIncrementPk = pkColumns.some(
      (col: ColumnMetadata) => col.options?.autoIncrement,
    );
    const itemFields = fieldsOf(item);
    const primaryKeyValue = pk ? itemFields[this.ctx.propKey(pk)] : undefined;

    const buildPkWhere = () =>
      pkColumns.map(
        (col: ColumnMetadata) =>
          sql`${raw(this.ctx.wrap(col.name))} = ${bindParam(keyParam(col, itemFields[this.ctx.propKey(col)]))}`,
      );

    const buildPkFindWhere = (pkValues?: DriverRow): WhereClause<T> => {
      const where: Record<string, unknown> = {};
      for (const col of pkColumns) {
        where[this.ctx.propKey(col)] = pkValues
          ? carriedKeyValue(entity, col, pkValues[col.name])
          : itemFields[this.ctx.propKey(col)];
      }
      return whereKey<T>(where);
    };

    return {
      entity,
      item,
      metadata,
      session,
      itemFields,
      pkColumns,
      pk,
      hasAutoIncrementPk,
      primaryKeyValue,
      relatedKey: new Map(),
      buildPkWhere,
      buildPkFindWhere,
    };
  }

  /**
   * Stages the column/value lists for saveInternal's single-row INSERT:
   * selects the insertable columns (undefined omission, computed / unset
   * auto-PK exclusion), then injects the auto-populated values —
   * @CreateTimestamp / @UpdateTimestamp, @Version initialization, and
   * client-side UUID PKs (which also write back onto `op.itemFields`).
   */
  private buildInsertValuePlan<T>(op: SaveOperation<T>): InsertValuePlan {
    const { entity, metadata, itemFields } = op;

    const computedCols = this.ctx.getComputedColumnNames(entity);
    // Resolved before the filter: these columns are auto-populated below
    // (timestamps, version, client-side UUID PKs), so they must survive
    // the undefined-value omission even when the entity has no value yet.
    const createTsCol = this.resolver.getCreateTimestampColumn(entity);
    const updateTsCol = this.resolver.getUpdateTimestampColumn(entity);
    const versionCol = this.resolver.getVersionColumn(entity);
    const insertableColumns = metadata.columns.filter(
      (column: ColumnMetadata) => {
        const isComputedColumn = computedCols.has(column.name);
        if (isComputedColumn) return false;

        const value = itemFields[this.ctx.propKey(column)];
        const isUnsetAutoIncrement =
          column.options?.autoIncrement &&
          (value === null || value === undefined);
        if (isUnsetAutoIncrement) return false;

        if (value === undefined) {
          const strategy = column.options?.generationStrategy;
          const isClientGeneratedUuid =
            strategy === "uuid" || strategy === "uuid-v7";
          const isAutoManagedColumn =
            column.name === createTsCol ||
            column.name === updateTsCol ||
            column.name === versionCol;
          // Auto-populated columns (client-side UUID PKs, timestamps,
          // version) must survive the undefined-omission so the values
          // injected below are written.
          if (isClientGeneratedUuid || isAutoManagedColumn) return true;

          // #368: undefined means "not provided" — omit the column so the
          // DB-side DEFAULT (and @Column({ default })) applies. An explicit
          // null still writes NULL.
          return false;
        }
        return true;
      },
    );

    const columns = insertableColumns.map((column: ColumnMetadata) => {
      return raw(this.ctx.wrap(column.name));
    });

    const values: RawValue[] = bindParams(
      insertableColumns.map((column: ColumnMetadata) => {
        const rawValue = itemFields[this.ctx.propKey(column)];
        return this.ctx.applyWriteTransform(column, rawValue, "save()");
      }),
    );

    // Auto-inject @CreateTimestamp / @UpdateTimestamp values (on INSERT)
    const now = new Date();
    if (createTsCol) {
      const idx = insertableColumns.findIndex(
        (col: ColumnMetadata) => col.name === createTsCol,
      );
      if (idx >= 0) {
        // Read via the property key — createTsCol is the DB column name after
        // the naming strategy, so item[createTsCol] would miss a user value.
        const existing = itemFields[this.ctx.propKey(insertableColumns[idx])];
        values[idx] = bindParam(existing ?? now);
      }
    }
    if (updateTsCol) {
      const idx = insertableColumns.findIndex(
        (col: ColumnMetadata) => col.name === updateTsCol,
      );
      if (idx >= 0) {
        const existing = itemFields[this.ctx.propKey(insertableColumns[idx])];
        values[idx] = bindParam(existing ?? now);
      }
    }

    // Auto-initialize the @Version column
    if (versionCol) {
      const versionIdx = insertableColumns.findIndex(
        (col: ColumnMetadata) => col.name === versionCol,
      );
      if (versionIdx >= 0) {
        values[versionIdx] = 1;
      }
    }

    // Auto-generate UUID PKs on the application side
    for (let i = 0; i < insertableColumns.length; i++) {
      const col = insertableColumns[i];
      const strategy = col.options?.generationStrategy;
      if (!strategy || strategy === "increment") continue;
      if (values[i] !== null && values[i] !== undefined) continue;

      // PostgreSQL uuid strategy: DB generates via DEFAULT gen_random_uuid()
      if (strategy === "uuid" && this.ctx.isPostgres()) {
        // exclude column from INSERT so DEFAULT kicks in
        columns.splice(i, 1);
        values.splice(i, 1);
        insertableColumns.splice(i, 1);
        i--;
        continue;
      }

      if (strategy === "uuid") {
        values[i] = randomUUID();
        itemFields[this.ctx.propKey(col)] = values[i];
      } else if (strategy === "uuid-v7") {
        values[i] = generateUUIDv7();
        itemFields[this.ctx.propKey(col)] = values[i];
      }
    }

    return { insertableColumns, columns, values, appended: [] };
  }

  /**
   * STI/TPT: adds (or sets) the discriminator column value on the staged
   * INSERT. Appended entries live past the `insertableColumns` range — the
   * TPT split relies on that layout to route them to the parent table.
   */
  private applyInsertDiscriminator<T>(
    op: SaveOperation<T>,
    plan: InsertValuePlan,
    strategy: InheritanceStrategy | null,
  ): void {
    const { insertableColumns, columns, values } = plan;
    const disc = this.insertDiscriminator(op.entity, strategy);
    if (!disc) return;
    const existingDiscIdx = insertableColumns.findIndex(
      (col: ColumnMetadata) => col.name === disc.columnName,
    );
    if (existingDiscIdx >= 0) {
      values[existingDiscIdx] = disc.value;
    } else {
      columns.push(raw(this.ctx.wrap(disc.columnName)));
      values.push(disc.value);
      plan.appended.push(disc.columnName);
    }
  }

  /**
   * Resolves the FK value of each `@ManyToOne` and owning `@OneToOne` (see
   * {@link resolveFkValue}) and writes it into the staged INSERT, appending
   * the join column when it isn't already staged. The tenant column keeps
   * the tenant of the context.
   */
  private applyInsertFkColumns<T>(
    op: SaveOperation<T>,
    plan: InsertValuePlan,
  ): void {
    const { entity, itemFields } = op;
    const { insertableColumns, columns, values } = plan;
    const tenantColumnName = this.ctx.resolveTenantColumnName(entity);

    for (const rel of this.resolver.resolveForeignKeyRelations(entity)) {
      for (const { joinColumn, part } of fkParts(rel)) {
        const existingIdx = insertableColumns.findIndex(
          (col: ColumnMetadata) => col.name === joinColumn,
        );

        const fkValue = this.resolveFkValue(rel, itemFields, part);
        if (fkValue === undefined) continue;
        const keyColumn = op.pkColumns.find((col) => col.name === joinColumn);
        if (keyColumn && fkValue !== null) {
          op.relatedKey.set(keyColumn, carriedKeyValue(entity, keyColumn, fkValue));
        }
        if (joinColumn === tenantColumnName) {
          this.ctx.assertSameTenant(entity, rel.propertyKey, fkValue);
          continue;
        }

        // A column another relation's key also holds is appended once.
        const appendedAt = plan.appended.indexOf(joinColumn);
        if (existingIdx >= 0) {
          values[existingIdx] = bindParam(fkValue);
        } else if (appendedAt >= 0) {
          values[insertableColumns.length + appendedAt] = bindParam(fkValue);
        } else {
          columns.push(raw(this.ctx.wrap(joinColumn)));
          values.push(bindParam(fkValue));
          plan.appended.push(joinColumn);
        }
      }
    }
  }

  /**
   * TPT (JOINED) child INSERT: splits the staged columns between the root and
   * child tables, INSERTs the parent row first, then the child row sharing the
   * generated PK, and completes the save (cascade, hooks, events, read-back).
   *
   * Returns null when the root metadata cannot be resolved — the caller falls
   * through to the generic single-table INSERT.
   */
  private async insertTptChild<T>(
    op: SaveOperation<T>,
    plan: InsertValuePlan,
    useReturning: boolean,
  ): Promise<{ result: T } | null> {
    const {
      entity,
      item,
      metadata,
      session,
      itemFields,
      pkColumns,
      pk,
    } = op;
    const { insertableColumns, columns, values } = plan;

    const root = this.inheritanceResolver.getRoot(entity)!;
    const rootMeta = this.resolver.resolveEntityMetadata(root);
    if (!rootMeta) return null;

    const rootColNames = new Set(
      rootMeta.columns.map((c: ColumnMetadata) => c.name),
    );
    const pkColNames = new Set(
      pkColumns.map((col: ColumnMetadata) => col.name),
    );

    // Split columns/values into parent and child buckets
    const parentCols: Sql[] = [];
    const parentVals: RawValue[] = [];
    const childCols: Sql[] = [];
    const childVals: RawValue[] = [];
    /** The names behind {@link childCols}, for finding the key among them. */
    const childColNames: string[] = [];
    const sharedKeys = this.relatedRootKeys(op, root);

    for (let i = 0; i < insertableColumns.length; i++) {
      const col = insertableColumns[i];
      const isPk = pkColNames.has(col.name);
      const isRoot = rootColNames.has(col.name);

      if (isPk || isRoot || sharedKeys.has(col.name)) {
        parentCols.push(columns[i]);
        parentVals.push(values[i]);
      }
      if (isPk || !isRoot) {
        childCols.push(columns[i]);
        childVals.push(values[i]);
        childColNames.push(col.name);
      }
    }

    // Appended columns (discriminator, FK) belong to the root, except the
    // join columns of the relations the child declares.
    const childJoinColumns = joinedChildJoinColumns(this.resolver, entity, root);
    // A relation's join column that is part of the key goes into both rows.
    for (let i = insertableColumns.length; i < columns.length; i++) {
      const name = plan.appended[i - insertableColumns.length];
      const isPk = pkColNames.has(name);
      const isChildColumn = childJoinColumns.has(name);
      if (isPk || !isChildColumn) {
        parentCols.push(columns[i]);
        parentVals.push(values[i]);
      }
      if (isPk || isChildColumn) {
        childCols.push(columns[i]);
        childVals.push(values[i]);
        childColNames.push(name);
      }
    }

    // 1. INSERT into the parent table
    const parentTableName = rootMeta.name;
    const parentReturningSql = useReturning ? raw(` RETURNING *`) : raw("");
    const parentInsertSql = sql`INSERT INTO ${raw(this.ctx.wrapTable(parentTableName))}
      (${join(parentCols, ", ")})
      VALUES (${join(parentVals, ", ")})${parentReturningSql}`;

    const parentResult = (await session.query<T>(
      parentInsertSql,
    )) as DriverExecResult;

    // The key the parent row was stored with: what RETURNING gave, else the
    // one the server generated. A key the item states is bound already.
    const parentRow = useReturning ? resultRows(parentResult)[0] : undefined;
    const storedKey = new Map<ColumnMetadata, unknown>();
    const isUnset = (col: ColumnMetadata) => {
      const value = childVals[childColNames.indexOf(col.name)];
      return value === undefined || value === null;
    };
    if (parentRow) {
      for (const col of pkColumns) storedKey.set(col, parentRow[col.name]);
    } else {
      const generated = this.generatedKey(op, pkColumns.filter(isUnset), parentResult);
      if (generated) storedKey.set(generated.column, generated.value);
    }

    // 2. INSERT into the child table (reusing the same PK)
    for (const [col, value] of storedKey) {
      if (value === undefined || value === null) continue;
      const bound = childColNames.indexOf(col.name);
      if (bound >= 0) {
        childVals[bound] = bindParam(value);
      } else {
        childCols.unshift(raw(this.ctx.wrap(col.name)));
        childVals.unshift(bindParam(value));
        childColNames.unshift(col.name);
      }
    }
    const unknown = pkColumns.find(isUnset);
    if (unknown) {
      const prop = this.ctx.propKey(unknown);
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `save(${entity.name}) cannot store the row of "${metadata.name}": the database gave the row of "${rootMeta.name}" its ${prop}, and this server does not report it.`,
        `Set ${prop} before saving, or let the ORM generate it with @PrimaryGeneratedColumn().`,
      );
    }

    const childInsertSql = sql`INSERT INTO ${raw(this.ctx.wrapTable(metadata.name))}
      (${join(childCols, ", ")})
      VALUES (${join(childVals, ", ")})`;
    await session.query<T>(childInsertSql);

    // Read the row back by the key it was stored with: the server may have
    // rounded the one the item states.
    const where: Record<string, unknown> = {};
    for (const col of pkColumns) {
      const prop = this.ctx.propKey(col);
      const given = storedKey.get(col);
      // An entity holds the key as reads convert it, which the database need not find.
      const stored = this.entityKey(entity, col, given);
      where[prop] = given == null ? this.insertedKeyValue(op, col) : carriedKeyValue(entity, col, given);
      // The rows it cascades to may refer to it through another relation too.
      if (stored != null && !this.statesKey(op, col) && itemFields[prop] !== stored) {
        const keyWaits = col === pk && keyWaitsForCascade(pk, given, stored);
        itemFields[prop] = keyWaits ? undefined : stored;
      }
    }
    const result = await this.findInserted(entity, pkColumns, where, session);

    const pkVal = storedKey.get(pk) ?? keyParam(pk, this.insertedKeyValue(op, pk));
    await this.completeInsert(op, pkVal, storedKey.has(pk));
    return { result: result as T };
  }

  /**
   * The shared afterInsert tail: lifecycle hooks, event-emitter channel and
   * EntitySubscriber notification, in that order.
   */
  private async emitAfterInsertEvents<T>(op: SaveOperation<T>): Promise<void> {
    const { entity, item } = op;
    await this.cascadeHandler.runHooks(entity, item, "afterInsert");
    await this.eventEmitter.emit("afterInsert", { entity, data: item });
    await this.ctx.notifySubscribers(entity, "afterInsert", {
      entity: item,
      manager: this.ctx.getManager(),
    } as InsertEvent<T>);
  }

  /**
   * Completes a saveInternal INSERT once the PK is known: writes the
   * generated PK back onto `item`, cascades O2M child saves in the same
   * session, then fires the afterInsert hook/event/subscriber sequence.
   *
   * `storedKey` is the key as the database holds it, which is what the
   * cascade takes: a foreign key column need not have the transformer of the
   * key it references. The key an item states goes before it.
   *
   * `reported` says whether the server gave `storedKey`. A relation's key it
   * did not give stays off the item: saved again for another relation, the
   * item would move its row instead of adding one.
   */
  private async completeInsert<T>(
    op: SaveOperation<T>,
    storedKey: unknown,
    reported = true,
  ): Promise<void> {
    const { entity, item, session, pk } = op;
    const pkProp = this.ctx.propKey(pk);
    const stated = this.statesKey(op);
    const key = stated ? op.itemFields[pkProp] : this.entityKey(entity, pk, storedKey);
    const cascadeId = stated ? keyParam(pk, key) : hasCustomRead(pk) ? storedKey : key;
    const assignKey = () => {
      if (reported || !op.relatedKey.has(pk)) this.assignGeneratedPk(item, pkProp, key);
    };
    // Before the cascade: the rows it saves may refer to the item through
    // another relation too.
    const keyWaits = keyWaitsForCascade(pk, storedKey, key);
    if (!keyWaits) assignKey();
    await this.cascadeHandler.cascadeSaveOneToMany(entity, item, cascadeId, session);
    if (keyWaits) assignKey();
    await this.emitAfterInsertEvents(op);
  }

  /**
   * Resolves the saved entity after the generic single-table INSERT, per
   * driver capability: RETURNING-row deserialization (PostgreSQL / MariaDB
   * 10.5+), a look-up by the inserted key on MySQL and SQLite without it (see
   * {@link readInsertedByKey}), and a raw-result fallback for anything else. Each
   * branch also completes the insert (cascade + PK write-back + afterInsert
   * sequence).
   */
  private async resolveInsertResult<T>(
    op: SaveOperation<T>,
    queryResult: DriverExecResult,
    useReturning: boolean,
  ): Promise<T> {
    const {
      entity,
      session,
      pk,
      buildPkFindWhere,
    } = op;

    const returnedRows = resultRows(queryResult);

    // MariaDB 10.5+ returns rows via RETURNING; fall through to the generic
    // `useReturning && results.length > 0` branch below instead of the insertId path.
    const mariaDbReturned =
      useReturning && this.ctx.isMySqlFamily() && returnedRows.length > 0;

    if (this.ctx.isMySqlFamily() && !mariaDbReturned) {
      return this.readInsertedByKey(op, queryResult);
    }

    // Drivers that support RETURNING *: deserialize directly from the returned row (when there are no eager relations)
    if (useReturning && returnedRows.length > 0) {
      const returnedRow = returnedRows[0];
      await this.completeInsert(op, returnedRow[pk.name]);

      const hasEagerRelations = this.ctx.hasEagerRelations(entity);
      if (!hasEagerRelations) {
        // #369: route the RETURNING row through ResultTransformer so DB
        // column names map back to property keys (explicit @Column({name})
        // and NamingStrategy) and column transformers apply on read.
        return ResultTransformerFactory.create().toEntity(entity, {
          results: this.returnedRows(entity, [returnedRow]),
          fields: [],
        }) as T;
      }
      return (await this.storedRow(entity, { where: buildPkFindWhere(returnedRow) }, session)) as T;
    }

    // SQLite without RETURNING: look up the inserted entity by its key
    if (this.ctx.isSqlite()) {
      return this.readInsertedByKey(op, queryResult);
    }

    await this.emitAfterInsertEvents(op);
    return queryResult as unknown as T;
  }

  /**
   * The key column the server generated in an INSERT without RETURNING, and
   * the value it reports: the auto-increment column, or the one key column
   * the statement gave no value. MySQL also reports a column that is
   * AUTO_INCREMENT without the entity declaring it, so an integer column
   * counts, unless the entity declares that another one takes the value. It
   * reports 0 when it generated nothing. SQLite reports a rowid for every row.
   */
  private generatedKey<T>(
    op: SaveOperation<T>,
    unset: ColumnMetadata[],
    result: DriverExecResult,
  ): { column: ColumnMetadata; value: unknown } | undefined {
    const declared = op.pkColumns.find((col) => col.options?.autoIncrement);
    if (this.ctx.isSqlite()) {
      return declared && { column: declared, value: Number(sqliteRunResult(result)?.lastInsertRowid) };
    }
    const [only, ...others] = unset;
    const undeclared =
      only &&
      others.length === 0 &&
      /^((tiny|small|medium|big)?int(eger)?\b|number$)/i.test(String(only.options?.type)) &&
      !op.metadata.columns.some((col) => col.options?.autoIncrement)
        ? only
        : undefined;
    const column = declared ?? undeclared;
    const value = okPacket(result)?.insertId;
    return column && Number(value ?? 0) !== 0 ? { column, value } : undefined;
  }

  /**
   * Completes an INSERT without RETURNING and reads its row back: by the
   * generated key column, which identifies the row alone, else by the key the
   * item or its relations state. A column of that key without a value is one
   * only the database knows (a DEFAULT). The rest of the key can still match
   * one row, which is the new one. Otherwise the caller gets the values it
   * saved, and a warning once per entity.
   */
  private async readInsertedByKey<T>(
    op: SaveOperation<T>,
    result: DriverExecResult,
  ): Promise<T> {
    const { entity, metadata, session, itemFields, pkColumns, pk } = op;
    const unset = pkColumns.filter((col) => this.insertedKeyValue(op, col) == null);
    const generated = this.generatedKey(op, unset, result);
    const key: Record<string, unknown> = {};
    if (generated) {
      key[this.ctx.propKey(generated.column)] = carriedKeyValue(entity, generated.column, generated.value);
    } else {
      for (const col of pkColumns) {
        if (!unset.includes(col)) key[this.ctx.propKey(col)] = this.insertedKeyValue(op, col);
      }
    }
    let saved: T | null | undefined;
    if (generated || unset.length === 0) {
      saved = await this.findInserted(entity, pkColumns, key, session);
    } else if (unset.length < pkColumns.length) {
      const [only, another] = await this.storedRows(
        entity,
        { where: whereKey<T>(this.withoutTimeOfDates(pkColumns, key)), take: 2, withDeleted: true },
        session,
      );
      if (only && !another) saved = only;
    }
    // A fragment such as `UUID()` gives another value the second time.
    const unknown = generated
      ? []
      : pkColumns.filter((col) => unset.includes(col) || isSqlFragment(key[this.ctx.propKey(col)]));
    if (!saved && unknown.length > 0) {
      this.warnUnreportedKey(entity, unknown.map((col) => this.ctx.propKey(col)));
      const values: Record<string, unknown> = Object.create(entity.prototype);
      for (const col of metadata.columns) {
        const prop = this.ctx.propKey(col);
        const value = unknown.includes(col) ? undefined : (key[prop] ?? itemFields[prop]);
        if (value !== undefined) values[prop] = value;
      }
      saved = values as T;
    }
    await this.completeInsert(
      op,
      generated?.column === pk
        ? generated.value
        : keyParam(pk, this.insertedKeyValue(op, pk) ?? fieldsOf(saved)[this.ctx.propKey(pk)]),
      generated?.column === pk,
    );
    return saved as T;
  }

  /**
   * The row an INSERT just stored under `key`, by property.
   *
   * A MySQL DATETIME column holds as many digits of a second as it was
   * created with, none by default, but a comparison takes all of them. A key
   * such as `new Date()` then misses its own row. The exact key goes first,
   * as a DATETIME(3) column holds the milliseconds. When no row has it, not
   * even a deleted one, the columns are taken for DATETIME(0). A column of
   * one or two digits is not told apart.
   */
  private async findInserted<T>(
    entity: ClazzType<T>,
    pkColumns: ColumnMetadata[],
    key: Record<string, unknown>,
    session: TransactionSessionManager,
  ): Promise<T | null> {
    const exact = this.withoutTimeOfDates(pkColumns, key);
    const find = (by: Record<string, unknown>, withDeleted = false) =>
      this.storedRow(entity, { where: whereKey<T>(by), withDeleted }, session);
    const found = await find(exact);
    if (found || !this.ctx.isMySqlFamily()) return found;

    const seconds = this.castTemporalKeys(pkColumns, exact, (type) => type !== "date");
    if (!seconds || (await find(exact, true))) return found;
    return find(seconds);
  }

  /**
   * `key` with what MySQL stores for a DATE column, which it compares with
   * the time of a given Date. MySQL rounds to the whole second first, so a
   * key in the last half second of a day is stored as the next day. MariaDB
   * cuts the digits off. The cast to DATETIME does what the server does.
   */
  private withoutTimeOfDates(
    pkColumns: ColumnMetadata[],
    key: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!this.ctx.isMySqlFamily()) return key;
    const seconds = this.castTemporalKeys(pkColumns, key, (type) => type === "date");
    if (!seconds) return key;
    for (const [prop, value] of Object.entries(seconds)) {
      if (value !== key[prop]) seconds[prop] = sql`CAST(${value as Sql} AS DATE)`;
    }
    return seconds;
  }

  /** `key` with its values of the temporal columns `of` picks cast to DATETIME, or undefined when it has none. */
  private castTemporalKeys(
    pkColumns: ColumnMetadata[],
    key: Record<string, unknown>,
    of: (columnType: string) => boolean,
  ): Record<string, unknown> | undefined {
    const cast: Record<string, unknown> = {};
    for (const col of pkColumns) {
      const columnType = col.options?.type;
      if (!columnType || !isTemporalColumnType(columnType) || !of(columnType)) continue;
      const prop = this.ctx.propKey(col);
      const value = keyParam(col, key[prop]);
      if (value instanceof Date || typeof value === "string") {
        cast[prop] = sql`CAST(${bindParam(value)} AS DATETIME)`;
      }
    }
    return Object.keys(cast).length > 0 ? { ...key, ...cast } : undefined;
  }

  /** The value an INSERT stores in a key column: its relation's key, else what the item states. */
  private insertedKeyValue<T>(op: SaveOperation<T>, col: ColumnMetadata): unknown {
    return op.relatedKey.get(col) ?? op.itemFields[this.ctx.propKey(col)];
  }

  private warnUnreportedKey(entity: ClazzType<any>, props: string[]): void {
    if (this.warnedUnreportedKeys.has(entity)) return;
    this.warnedUnreportedKeys.add(entity);
    this.ctx.getLogger().warn(
      `save(${entity.name}) stored a row whose ${props.join(", ")} the database chose, and this server does not report it. ` +
        `The returned entity has the values you saved, without ${props.join(", ")}. ` +
        `Set ${props.join(", ")} before saving to get the stored row.`,
    );
  }

  /**
   * Stages the SET clauses for saveInternal's UPDATE: selects the updatable
   * columns (PK / @Version / computed / STI discriminator excluded,
   * undefined omission), auto-injects @UpdateTimestamp, and resolves each
   * ManyToOne relation's FK value (relation object → shadow `${prop}Id`
   * accessor → explicit `option.fkProperty`) into the SET list.
   */
  private buildUpdateSetPlan<T>(
    op: SaveOperation<T>,
    tenantColumnName: string | null = null,
    site = "save()",
  ): UpdateSetPlan {
    const { entity, metadata, itemFields, pkColumns } = op;

    const versionColName = this.resolver.getVersionColumn(entity);
    const pkColumnNames = new Set(
      pkColumns.map((col: ColumnMetadata) => col.name),
    );
    const computedColsForUpdate = this.ctx.getComputedColumnNames(entity);
    // STI: the discriminator column is excluded from UPDATE
    const updateDiscCol = this.inheritanceResolver.getDiscriminatorColumn(entity);
    const updatableColumns = metadata.columns.filter(
      (column: ColumnMetadata) => {
        if (computedColsForUpdate.has(column.name)) return false;
        if (pkColumnNames.has(column.name)) return false;
        if (versionColName && column.name === versionColName) return false;
        if (updateDiscCol && column.name === updateDiscCol.name) return false;
        // The tenant discriminator is ORM-owned while a tenant predicate
        // applies: an entity that round-tripped through find() carries it, and
        // writing it back would let a save move the row to another tenant.
        if (tenantColumnName && column.name === tenantColumnName) return false;
        return itemFields[this.ctx.propKey(column)] !== undefined;
      },
    );
    const assignments = updatableColumns.map((column: ColumnMetadata) => {
      const rawValue = itemFields[this.ctx.propKey(column)];
      const value = this.ctx.applyWriteTransform(column, rawValue, site);
      return { column: column.name, value };
    });

    const appended: string[] = [];

    // Auto-inject @UpdateTimestamp
    const updateTsColName = this.resolver.getUpdateTimestampColumn(entity);
    if (updateTsColName) {
      const existingIdx = updatableColumns.findIndex(
        (col: ColumnMetadata) => col.name === updateTsColName,
      );
      const updateNow = { column: updateTsColName, value: new Date() };
      if (existingIdx >= 0) {
        assignments[existingIdx] = updateNow;
      } else {
        assignments.push(updateNow);
        appended.push(updateTsColName);
      }
    }

    const ownTenantColumn = this.ctx.resolveTenantColumnName(entity);
    // The FK of each @ManyToOne / owning @OneToOne the item states. A
    // relation the item leaves out keeps its stored key; `null` clears it.
    for (const rel of this.resolver.resolveForeignKeyRelations(entity)) {
      for (const { joinColumn, part } of fkParts(rel)) {
        const fkValue = this.resolveFkValue(rel, itemFields, part);
        if (fkValue === undefined) continue;
        // A key over several columns can hold columns of the row's own
        // primary key, which the WHERE pins. resolveFkValue has refused a
        // value that disagrees with them, so there is nothing to set.
        if (isCompositeJoin(rel) && pkColumnNames.has(joinColumn)) continue;
        if (joinColumn === ownTenantColumn) {
          if (tenantColumnName) {
            this.ctx.assertSameTenant(entity, rel.propertyKey, fkValue);
            continue;
          }
          // Outside the tenant scope a related row may move the row, but
          // clearing the relation leaves its tenant alone.
          if (fkValue === null && isCompositeJoin(rel)) continue;
        }

        // A column another relation's key also holds is set once.
        const assignment = { column: joinColumn, value: fkValue };
        const existingIdx = assignments.findIndex((a) => a.column === joinColumn);
        if (existingIdx >= 0) {
          assignments[existingIdx] = assignment;
        } else {
          assignments.push(assignment);
          appended.push(joinColumn);
        }
      }
    }

    const updateMap = assignments.map(
      ({ column, value }) => sql`${raw(this.ctx.wrap(column))} = ${bindParam(value)}`,
    );
    return { updatableColumns, updateMap, versionColName, appended, assignments };
  }

  /**
   * The shared afterUpdate tail: O2M cascade in the same session, lifecycle
   * hooks, event-emitter channel and EntitySubscriber notification, in that
   * order.
   */
  private async completeUpdate<T>(
    op: SaveOperation<T>,
    databaseEntity: T | null,
  ): Promise<void> {
    const { entity, item, session, pk, primaryKeyValue } = op;
    await this.cascadeHandler.cascadeSaveOneToMany(entity, item, keyParam(pk, primaryKeyValue), session);
    await this.cascadeHandler.runHooks(entity, item, "afterUpdate");
    await this.eventEmitter.emit("afterUpdate", { entity, data: item });
    await this.ctx.notifySubscribers(entity, "afterUpdate", {
      entity: item,
      databaseEntity,
      manager: this.ctx.getManager(),
    } as UpdateEvent<T>);
  }

  /**
   * TPT (JOINED) child UPDATE: splits the staged SET clauses between the root
   * and child tables (extra entries such as @UpdateTimestamp / @Version go to
   * the root), enforces the optimistic-lock / existence contract on the first
   * statement that runs, then completes the save (cascade, hooks, events,
   * read-back).
   *
   * Returns null when the root metadata cannot be resolved — the caller falls
   * through to the generic single-table UPDATE.
   */
  private async updateTptChild<T>(
    op: SaveOperation<T>,
    plan: UpdateSetPlan,
    pkWhereClauses: Sql[],
    currentVersion: unknown,
    databaseEntity: T | null,
    tenantWhere: Sql | null = null,
  ): Promise<{ result: T } | null> {
    const { entity, metadata, session, buildPkWhere, buildPkFindWhere } = op;
    const { updatableColumns, updateMap, versionColName } = plan;

    const root = this.inheritanceResolver.getRoot(entity)!;
    const rootMeta = this.resolver.resolveEntityMetadata(root);
    if (!rootMeta) return null;

    const rootColNames = new Set(
      rootMeta.columns.map((c: ColumnMetadata) => c.name),
    );

    const parentUpdateMap: Sql[] = [];
    const childUpdateMap: Sql[] = [];

    const sharedKeys = this.relatedRootKeys(op, root);
    for (let i = 0; i < updatableColumns.length; i++) {
      const { name } = updatableColumns[i];
      const isRoot = rootColNames.has(name);
      if (isRoot || sharedKeys.has(name)) parentUpdateMap.push(updateMap[i]);
      if (!isRoot) childUpdateMap.push(updateMap[i]);
    }

    // Appended items (@UpdateTimestamp, @Version, FK) belong on the parent
    // table, except the join columns of the relations the child declares.
    const childJoinColumns = joinedChildJoinColumns(this.resolver, entity, root);
    for (let i = updatableColumns.length; i < updateMap.length; i++) {
      const toChild = childJoinColumns.has(
        plan.appended[i - updatableColumns.length],
      );
      (toChild ? childUpdateMap : parentUpdateMap).push(updateMap[i]);
    }

    let parentAffected: number | null = null;
    if (parentUpdateMap.length > 0) {
      const parentUpdateSql = sql`UPDATE ${raw(this.ctx.wrapTable(rootMeta.name))}
        SET ${join(parentUpdateMap, ", ")}
        WHERE ${join(pkWhereClauses, " AND ")}`;
      const parentResult = (await session.query<T>(
        parentUpdateSql,
      )) as DriverExecResult;
      parentAffected = this.affectedCount(parentResult);

      // Same contract as the single-table UPDATE path: a guarded parent
      // UPDATE that matched nothing is a stale @Version write (the version
      // increment always lands in parentUpdateMap, so the guard is enforced
      // here before the child statement runs); without a guard, 0 matched
      // rows means the PK doesn't exist — confirmed with the value-identical
      // probe for MySQL.
      if (parentAffected === 0) {
        await this.assertUpdateMatchedRow(op, rootMeta.name, {
          versionColName,
          currentVersion,
          tenantWhere,
        });
      }
    }

    const assertChildRow = async (): Promise<void> => {
      const probe = await session.query(
        sql`SELECT 1 AS "probe" FROM ${raw(this.ctx.wrapTable(metadata.name))} WHERE ${join(buildPkWhere(), " AND ")} LIMIT 1`,
      );
      if (resultRows(probe).length > 0) return;
      throw new EntityNotFoundError(
        entity.name,
        parentAffected === null
          ? "save() attempted an UPDATE but no row matched the primary key."
          : `save() attempted an UPDATE but the row with this primary key has no part in the table of ${entity.name}: it is a row of another class.`,
      );
    };

    if (childUpdateMap.length > 0) {
      // The child table has no @Version column — the optimistic-lock
      // guard baked into pkWhereClauses references the root table only,
      // so the child UPDATE filters by primary key alone. The parent
      // UPDATE above already enforced the version inside this same
      // transaction.
      // The tenant column lives on the root table, so a child-only UPDATE
      // cannot carry the predicate. When no parent statement ran to enforce
      // it, confirm the root row belongs to this tenant first — otherwise a
      // foreign PK would still reach the child table.
      if (tenantWhere && parentAffected === null) {
        const ownerProbe = await session.query(
          sql`SELECT 1 AS "probe" FROM ${raw(this.ctx.wrapTable(rootMeta.name))} WHERE ${join([...buildPkWhere(), tenantWhere], " AND ")} LIMIT 1`,
        );
        if (resultRows(ownerProbe).length === 0) {
          throw new EntityNotFoundError(
            entity.name,
            "save() attempted an UPDATE but no row matched the primary key in the active tenant.",
          );
        }
      }

      const childPkWhere = buildPkWhere();
      const childUpdateSql = sql`UPDATE ${raw(this.ctx.wrapTable(metadata.name))}
        SET ${join(childUpdateMap, ", ")}
        WHERE ${join(childPkWhere, " AND ")}`;
      const childResult = (await session.query<T>(
        childUpdateSql,
      )) as DriverExecResult;

      // The key can be there in the root table alone, as the row of the root
      // or of another subclass.
      if (this.affectedCount(childResult) === 0) await assertChildRow();
    }

    await this.completeUpdate(op, databaseEntity);

    const tptResult = await this.ctx.findOneInternal(
      entity,
      { where: buildPkFindWhere() },
      session,
    );
    if (!tptResult && childUpdateMap.length === 0) await assertChildRow();
    return { result: tptResult as T };
  }

  /**
   * The 0-affected-rows contract shared by saveInternal's single-table UPDATE
   * and the TPT parent UPDATE.
   *
   * Without a tenant predicate the rules are the historical ones: a write
   * guarded by @Version that matched nothing is a stale version, otherwise an
   * existence probe separates a missing PK from MySQL's value-identical
   * UPDATE (which also reports 0).
   *
   * With a tenant predicate the probe runs *first* and carries that predicate:
   * a PK that exists in another tenant must read as "not found here", never as
   * a stale @Version — and the probe must be scoped, or a foreign row would
   * satisfy it and the save would go back to being a silent no-op.
   */
  private async assertUpdateMatchedRow<T>(
    op: SaveOperation<T>,
    tableName: string,
    guards: {
      versionColName: string | null;
      currentVersion: unknown;
      tenantWhere: Sql | null;
      /** A SINGLE_TABLE child's discriminator predicate. */
      subtypeWhere?: Sql | null;
    },
  ): Promise<void> {
    const { entity, session, buildPkWhere } = op;
    const { versionColName, currentVersion, tenantWhere } = guards;
    const subtypeWhere = guards.subtypeWhere ?? null;
    const guardedByVersion =
      !!versionColName &&
      currentVersion !== undefined &&
      currentVersion !== null;

    const rowExists = async (extra: Sql[]): Promise<boolean> => {
      const where = [...buildPkWhere(), ...extra];
      const probeResult = await session.query(
        sql`SELECT 1 AS "probe" FROM ${raw(this.ctx.wrapTable(tableName))} WHERE ${join(where, " AND ")} LIMIT 1`,
      );
      return resultRows(probeResult).length > 0;
    };

    const scope = [tenantWhere, subtypeWhere].filter(
      (clause): clause is Sql => clause !== null,
    );
    if (scope.length > 0) {
      if (!(await rowExists(scope))) {
        const where = [
          tenantWhere ? "in the active tenant" : null,
          subtypeWhere ? `as a '${entity.name}' row` : null,
        ]
          .filter(Boolean)
          .join(" ");
        throw new EntityNotFoundError(
          entity.name,
          `save() attempted an UPDATE but no row matched the primary key ${where}.` +
            (subtypeWhere
              ? " The key may belong to another subtype sharing the table."
              : ""),
        );
      }
      if (guardedByVersion) {
        throw new OptimisticLockError(entity.name, currentVersion as number);
      }
      return;
    }

    if (guardedByVersion) {
      throw new OptimisticLockError(entity.name, currentVersion as number);
    }

    // 0 affected rows means no row matched the primary key — except on
    // MySQL, where affectedRows can also be 0 for a value-identical
    // UPDATE, so confirm with an existence probe before failing.
    // Without this the save was a silent no-op: afterUpdate hooks and
    // subscribers still fired and save() returned null cast as T.
    if (!(await rowExists([]))) {
      throw new EntityNotFoundError(
        entity.name,
        "save() attempted an UPDATE but no row matched the primary key.",
      );
    }
  }

  /**
   * Executes saveInternal's generic single-table UPDATE and enforces the
   * 0-affected-rows contract: a guarded write that matched nothing is a stale
   * @Version (OptimisticLockError); otherwise an existence probe distinguishes
   * a missing PK (EntityNotFoundError) from MySQL's value-identical UPDATE.
   * Returns the RETURNING row when the driver supports it, else null.
   */
  private async executeSingleTableUpdate<T>(
    op: SaveOperation<T>,
    updateMap: Sql[],
    pkWhereClauses: Sql[],
    versionColName: string | null,
    currentVersion: unknown,
    useReturningForUpdate: boolean,
    tenantWhere: Sql | null = null,
    subtypeWhere: Sql | null = null,
  ): Promise<DriverRow | null> {
    const { entity, metadata, session } = op;

    const updateReturningSql = useReturningForUpdate
      ? raw(` RETURNING *`)
      : raw("");
    const updateSql = sql`
        UPDATE ${raw(this.ctx.wrapTable(metadata.name))}
        SET ${join(updateMap, ", ")}
        WHERE ${join(pkWhereClauses, " AND ")}${updateReturningSql}
              `;
    const updateStart = Date.now();
    this.ctx.beginTrackQuery();
    const updateResult = (await session.query<T>(
      updateSql,
    )) as DriverExecResult;
    this.ctx.trackQuery(
      entity.name,
      updateSql.text ?? String(updateSql),
      Date.now() - updateStart,
    );

    const affected = this.affectedCount(updateResult);
    if (affected === 0) {
      await this.assertUpdateMatchedRow(op, metadata.name, {
        versionColName,
        currentVersion,
        tenantWhere,
        subtypeWhere,
      });
    }

    const updatedRows = resultRows(updateResult);
    if (useReturningForUpdate && updatedRows.length > 0) {
      return updatedRows[0];
    }
    return null;
  }

  async saveMany<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): Promise<InstanceType<ClazzType<T>>[]> {
    const runs = rowRunsOf(entity, items);
    if (runs.length === 0) return [];
    if (runs.length === 1) return this.saveRun(runs[0].rowClass, items);
    const saved = await this.cascadeHandler.collectingStored(items, (add) =>
      this.writeRuns(runs, async (run, session) => {
        const rows = await this.saveRun(run.rowClass, run.rows, session);
        add(run.rows, rows);
        return rows;
      }),
    );
    return saved.flat();
  }

  /**
   * Runs a write of several rows once for each run of rows of one class (see
   * {@link rowRunsOf}), in input order and in one transaction. A single run
   * opens the transaction itself.
   */
  private async writeRuns<T, R>(
    runs: RowRun<T, Partial<T>>[],
    write: (
      run: RowRun<T, Partial<T>>,
      session?: TransactionSessionManager,
    ) => Promise<R>,
  ): Promise<R[]> {
    if (runs.length <= 1) return Promise.all(runs.map((run) => write(run)));
    return this.ctx.executeInTransaction(async (session) => {
      const results: R[] = [];
      for (const run of runs) results.push(await write(run, session));
      return results;
    });
  }

  /** {@link saveMany} for rows that are all written as `entity`. */
  private async saveRun<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    existingSession?: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    // #214: attempt the batch INSERT optimization
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (metadata) {
      const pkColumns = metadata.columns.filter(
        (col: ColumnMetadata) => col.options?.primary,
      );
      const pk = pkColumns[0];
      const hasGeneratedPk = pkColumns.some(
        (col: ColumnMetadata) =>
          col.options?.autoIncrement ||
          col.options?.generationStrategy === "uuid" ||
          col.options?.generationStrategy === "uuid-v7",
      );
      const canBatchInsert =
        hasGeneratedPk &&
        pkColumns.length === 1 &&
        !this.isJoinedChild(entity) &&
        items.every((item) => {
          const pkValue = pk ? fieldsOf(item)[this.ctx.propKey(pk)] : undefined;
          return pkValue === null || pkValue === undefined;
        });

      if (canBatchInsert) {
        this.ctx.validateWriteInputKeys(entity, metadata, items, "saveMany");
        for (const item of items) {
          EntityValidator.validate(entity, item);
        }

        return this.ctx.executeInTransaction((session) =>
          restoreOnRollback(session, items, async () => {
            // ManyToOne cascade joins this transaction via ALS (#414) so the
            // cascade-saved parents roll back together with the batch INSERT.
            await runInSession(session, async () => {
              for (const item of items) {
                await this.cascadeHandler.cascadeSaveManyToOne(entity, item);
              }
            });
            return this.saveManyBatchInsert(entity, pk, items, session);
          }),
          existingSession,
        );
      }
    }

    const batchUpdateKey = metadata
      ? this.batchUpdateKey(entity, metadata, items)
      : null;

    // Fallback: sequential saves
    return this.ctx.executeInTransaction(async (session) => {
      if (
        metadata &&
        batchUpdateKey &&
        (await this.allRowsExist(metadata, batchUpdateKey, items, session))
      ) {
        return this.saveManyBatchUpdate(entity, metadata, items, session);
      }
      const results: InstanceType<ClazzType<T>>[] = [];
      for (const item of items) {
        const saved = await this.saveInternal(entity, item, session, "saveMany");
        results.push(saved);
      }
      return results;
    }, existingSession);
  }

  /**
   * The key column when saveMany() may write `items` as batched UPDATEs, or
   * null when each goes through save(): a single item, a composite key, a
   * JOINED child (two tables) or a TABLE_PER_CLASS root (one table per
   * subclass), a row without its key, or one key given twice, which
   * save() would write twice in order. A key that cannot be told from the
   * row's by its value goes through save() too ({@link isPlainKey}).
   *
   * A database-generated key is an UPDATE by its presence, as in save(). A
   * key the caller chooses still needs {@link allRowsExist}.
   */
  private batchUpdateKey<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): ColumnMetadata | null {
    if (items.length < 2) return null;
    const pkColumns = metadata.columns.filter(
      (col: ColumnMetadata) => col.options?.primary,
    );
    if (pkColumns.length !== 1) return null;
    if (
      this.isJoinedChild(entity) ||
      isTpcPolymorphicRoot(this.inheritanceResolver, entity)
    ) {
      return null;
    }
    const pk = pkColumns[0];
    const keys = new Set<string>();
    for (const item of items) {
      const value = fieldsOf(item)[this.ctx.propKey(pk)];
      const present = pk.options?.autoIncrement
        ? !!value
        : value !== undefined && value !== null;
      if (!present || !this.isPlainKey(pk, value)) return null;
      keys.add(batchKey(value));
    }
    return keys.size === items.length ? pk : null;
  }

  /**
   * Whether a key an item states has the value that a read of its row gives.
   * A `sql` fragment, a value that only reads convert, and a date as text do
   * not, nor does a date with a time in a DATE column.
   */
  private isPlainKey(pk: ColumnMetadata, value: unknown): boolean {
    if (isSqlFragment(value) || convertsOnReadOnly(pk)) return false;
    const type = pk.options?.type;
    return !isTemporalColumnType(type) || (value instanceof Date && type !== "date");
  }

  /**
   * Whether every item names a stored row, so save() would UPDATE each of
   * them. A database-generated key answers by its presence; a key the
   * caller chooses is looked up, as save() does, in one SELECT.
   */
  private async allRowsExist<T>(
    metadata: EntityScannerMetadata,
    pk: ColumnMetadata,
    items: Partial<T>[],
    session: TransactionSessionManager,
  ): Promise<boolean> {
    if (pk.options?.autoIncrement) return true;
    const column = raw(this.ctx.wrap(pk.name));
    const table = raw(this.ctx.wrapTable(metadata.name));
    let found = 0;
    for (let i = 0; i < items.length; i += BATCH_UPDATE_PARAM_BUDGET) {
      const keys = items
        .slice(i, i + BATCH_UPDATE_PARAM_BUDGET)
        .map((item) => sql`${bindParam(keyParam(pk, fieldsOf(item)[this.ctx.propKey(pk)]))}`);
      const probe = await session.query(
        sql`SELECT ${column} FROM ${table} WHERE ${column} IN (${join(keys, ", ")})`,
      );
      found += resultRows(probe).length;
    }
    return found === items.length;
  }

  /**
   * saveMany() over rows that all exist: what save() does for each of
   * them, in a few statements. Every item is validated first. Then, in
   * slices that keep each statement under the bind-parameter budget,
   * {@link updateBatch} writes them.
   */
  private async saveManyBatchUpdate<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
    session: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    this.ctx.validateWriteInputKeys(entity, metadata, items, "saveMany");
    for (const item of items) {
      EntityValidator.validate(entity, item);
    }
    // Two parameters per column of each row (its key and its value), plus
    // the key and the version in the WHERE clause.
    const columnCount =
      metadata.columns.length +
      this.resolver
        .resolveForeignKeyRelations(entity)
        .reduce((count, rel) => count + fkParts(rel).length, 0);
    const rowsPerStatement = Math.max(
      1,
      Math.min(
        BATCH_UPDATE_MAX_ROWS,
        Math.floor(BATCH_UPDATE_PARAM_BUDGET / (2 * columnCount + 2)),
      ),
    );
    return restoreOnRollback(session, items, async () => {
      const results: InstanceType<ClazzType<T>>[] = [];
      for (let i = 0; i < items.length; i += rowsPerStatement) {
        const slice = items.slice(i, i + rowsPerStatement);
        results.push(...(await this.updateBatch(entity, metadata, slice, session)));
      }
      return results;
    });
  }

  /**
   * One batched UPDATE with save()'s update semantics. Each step runs for
   * every item before the next step starts:
   *
   * 1. The ManyToOne cascade.
   * 2. One read of the stored rows, when an update subscriber wants them.
   * 3. beforeUpdate hooks, events and subscribers.
   * 4. The SET values save() would write (write transforms,
   *    `@UpdateTimestamp`, foreign keys), joined per column as
   *    `CASE key WHEN ? THEN ? ... ELSE column END`. The WHERE clause keeps
   *    each row's `@Version` guard and the tenant and subtype predicates.
   * 5. The affected-row check, which throws what save() throws for the
   *    first row that was not written.
   * 6. The OneToMany cascade, afterUpdate hooks, events and subscribers.
   * 7. The read-back: the RETURNING rows, or one SELECT.
   */
  private async updateBatch<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
    session: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    await runInSession(session, async () => {
      for (const item of items) {
        await this.cascadeHandler.cascadeSaveManyToOne(entity, item);
      }
    });
    const ops = items.map((item) =>
      this.saveOperation(entity, item, metadata, session),
    );
    const pk = ops[0].pk;
    const keyOf = (op: SaveOperation<T>): unknown =>
      keyParam(pk, op.itemFields[this.ctx.propKey(pk)]);

    const tenantWhere = this.ctx.buildTenantWhereClause(entity, undefined, "root");
    const tenantColumnName = tenantWhere
      ? this.ctx.resolveTenantColumnName(entity)
      : null;
    const subtypeWhere = this.stiDiscriminatorClause(entity);

    const wantsDatabaseEntity =
      this.ctx.hasSubscriberFor(entity, "beforeUpdate") ||
      this.ctx.hasSubscriberFor(entity, "afterUpdate");
    const databaseEntities = wantsDatabaseEntity
      ? await this.readByKeys(entity, pk, ops, session)
      : new Map<string, T>();
    const databaseEntityOf = (op: SaveOperation<T>): T | null =>
      databaseEntities.get(batchKey(keyOf(op))) ?? null;

    for (const op of ops) {
      await this.cascadeHandler.runHooks(entity, op.item, "beforeUpdate");
      await this.eventEmitter.emit("beforeUpdate", { entity, data: op.item });
      await this.ctx.notifySubscribers(entity, "beforeUpdate", {
        entity: op.item,
        databaseEntity: databaseEntityOf(op),
        manager: this.ctx.getManager(),
      } as UpdateEvent<T>);
    }
    for (const op of ops) {
      this.ctx.assertTenantColumnOnUpdate(entity, op.item);
    }

    const plans = ops.map((op) =>
      this.buildUpdateSetPlan(op, tenantColumnName, "saveMany()"),
    );
    const versionColName = plans[0].versionColName;
    const versionColumn = versionColName
      ? metadata.columns.find((c: ColumnMetadata) => c.name === versionColName)
      : undefined;
    // save() runs no UPDATE for a row with nothing to set.
    const writes = ops
      .map((op, i) => {
        const currentVersion = versionColumn
          ? op.itemFields[this.ctx.propKey(versionColumn)]
          : undefined;
        return {
          op,
          assignments: plans[i].assignments,
          currentVersion,
          guarded:
            !!versionColName &&
            currentVersion !== undefined &&
            currentVersion !== null,
        };
      })
      .filter((w) => w.assignments.length > 0 || versionColName);

    const useReturning =
      typeof this.driver?.supportsReturning === "function" &&
      this.driver.supportsReturning();
    let returned: DriverRow[] | null = null;
    if (writes.length > 0) {
      const wrappedPk = raw(this.ctx.wrap(pk.name));
      const branches = new Map<string, Sql[]>();
      for (const w of writes) {
        const key = bindParam(keyOf(w.op));
        for (const { column, value } of w.assignments) {
          let list = branches.get(column);
          if (!list) {
            list = [];
            branches.set(column, list);
          }
          list.push(sql`WHEN ${key} THEN ${bindParam(value)}`);
        }
      }
      const setClauses = [...branches].map(([column, whens]) => {
        const col = raw(this.ctx.wrap(column));
        return sql`${col} = CASE ${wrappedPk} ${join(whens, " ")} ELSE ${col} END`;
      });
      if (versionColName) {
        const v = raw(this.ctx.wrap(versionColName));
        setClauses.push(sql`${v} = ${v} + 1`);
      }
      const keyWhere = writes.some((w) => w.guarded)
        ? sql`(${join(
            writes.map((w) =>
              w.guarded
                ? sql`(${wrappedPk} = ${bindParam(keyOf(w.op))} AND ${raw(this.ctx.wrap(versionColName!))} = ${bindParam(w.currentVersion)})`
                : sql`${wrappedPk} = ${bindParam(keyOf(w.op))}`,
            ),
            " OR ",
          )})`
        : sql`${wrappedPk} IN (${join(
            writes.map((w) => sql`${bindParam(keyOf(w.op))}`),
            ", ",
          )})`;
      const where = [keyWhere, tenantWhere, subtypeWhere].filter(
        (clause): clause is Sql => clause !== null,
      );
      const updateSql = sql`UPDATE ${raw(this.ctx.wrapTable(metadata.name))} SET ${join(setClauses, ", ")} WHERE ${join(where, " AND ")}${raw(useReturning ? " RETURNING *" : "")}`;

      const start = Date.now();
      this.ctx.beginTrackQuery();
      const updateResult = (await session.query<T>(updateSql)) as DriverExecResult;
      this.ctx.trackQuery(entity.name, updateSql.text, Date.now() - start);

      returned = useReturning ? resultRows(updateResult) : null;
      const affected = returned ? returned.length : this.affectedCount(updateResult);
      if (affected < writes.length) {
        await this.assertBatchUpdateMatched(metadata, pk, writes, {
          versionColName,
          tenantWhere,
          subtypeWhere,
          returned,
        });
      }
    }

    for (const op of ops) {
      await this.completeUpdate(op, databaseEntityOf(op));
    }

    // The read-back save() does: the RETURNING row, else a SELECT by key.
    const saved = new Map<string, T>();
    if (returned && !this.ctx.hasEagerRelations(entity)) {
      const rows = ResultTransformerFactory.create().toEntities(entity, {
        results: this.returnedRows(entity, returned),
        fields: [],
      }) as T[];
      for (const row of rows) {
        saved.set(batchKey(keyParam(pk, fieldsOf(row)[this.ctx.propKey(pk)])), row);
      }
    }
    const unread = ops.filter((op) => !saved.has(batchKey(keyOf(op))));
    if (unread.length > 0) {
      for (const [key, row] of await this.readByKeys(entity, pk, unread, session)) {
        saved.set(key, row);
      }
    }
    return ops.map(
      (op) => (saved.get(batchKey(keyOf(op))) ?? null) as InstanceType<ClazzType<T>>,
    );
  }

  /**
   * The rows of `ops` by key, as save()'s pre-read and read-back see them,
   * under the {@link batchKey} of the key the database holds.
   */
  private async readByKeys<T>(
    entity: ClazzType<T>,
    pk: ColumnMetadata,
    ops: SaveOperation<T>[],
    session: TransactionSessionManager,
  ): Promise<Map<string, T>> {
    const keys = ops.map((op) => op.itemFields[this.ctx.propKey(pk)]);
    const rows = await this.storedRows(
      entity,
      { where: whereByProps<T>({ [this.ctx.propKey(pk)]: keys }) },
      session,
    );
    const byKey = new Map<string, T>();
    for (const row of rows) {
      byKey.set(batchKey(keyParam(pk, fieldsOf(row)[this.ctx.propKey(pk)])), row);
    }
    return byKey;
  }

  /**
   * A batched UPDATE wrote fewer rows than it named: throws what save()
   * would throw for the first item, in input order, that was not written.
   *
   * RETURNING names the rows written. Otherwise the rows are read back. A
   * row missing from the active tenant or subtype goes through
   * {@link assertUpdateMatchedRow}, as in save(). A guarded row whose
   * version is not one past the item's is stale. When every row is in place
   * and the UPDATE bumps a version, a guarded row must still have lost: a
   * concurrent writer took it to the version this UPDATE would have
   * written, so the first guarded item is reported. Without a version, rows
   * that are all in place are MySQL counting only changed rows, as save()
   * allows.
   */
  private async assertBatchUpdateMatched<T>(
    metadata: EntityScannerMetadata,
    pk: ColumnMetadata,
    writes: {
      op: SaveOperation<T>;
      currentVersion: unknown;
      guarded: boolean;
    }[],
    context: {
      versionColName: string | null;
      tenantWhere: Sql | null;
      subtypeWhere: Sql | null;
      returned: DriverRow[] | null;
    },
  ): Promise<void> {
    const { versionColName, tenantWhere, subtypeWhere, returned } = context;
    const keyOf = (op: SaveOperation<T>): unknown =>
      keyParam(pk, op.itemFields[this.ctx.propKey(pk)]);
    const guards = (currentVersion: unknown) => ({
      versionColName,
      currentVersion,
      tenantWhere,
      subtypeWhere,
    });

    if (returned) {
      const written = new Set(returned.map((row) => batchKey(row[pk.name])));
      for (const w of writes) {
        if (!written.has(batchKey(keyOf(w.op)))) {
          await this.assertUpdateMatchedRow(w.op, metadata.name, guards(w.currentVersion));
        }
      }
      return;
    }

    const column = raw(this.ctx.wrap(pk.name));
    const versionSelect = versionColName
      ? sql`, ${raw(this.ctx.wrap(versionColName))} AS ${raw(this.ctx.wrap("version"))}`
      : sql``;
    const where = [
      sql`${column} IN (${join(writes.map((w) => sql`${bindParam(keyOf(w.op))}`), ", ")})`,
      tenantWhere,
      subtypeWhere,
    ].filter((clause): clause is Sql => clause !== null);
    const probe = await writes[0].op.session.query(
      sql`SELECT ${column} AS ${raw(this.ctx.wrap("key"))}${versionSelect} FROM ${raw(this.ctx.wrapTable(metadata.name))} WHERE ${join(where, " AND ")}`,
    );
    const stored = new Map<string, unknown>(
      resultRows(probe).map((row) => [batchKey(row.key), row.version]),
    );

    let firstGuarded: (typeof writes)[number] | null = null;
    for (const w of writes) {
      const key = batchKey(keyOf(w.op));
      if (!stored.has(key)) {
        await this.assertUpdateMatchedRow(w.op, metadata.name, guards(w.currentVersion));
        continue;
      }
      if (!w.guarded) continue;
      firstGuarded ??= w;
      if (Number(stored.get(key)) !== Number(w.currentVersion) + 1) {
        throw new OptimisticLockError(w.op.entity.name, w.currentVersion as number);
      }
    }
    if (versionColName && firstGuarded) {
      throw new OptimisticLockError(
        firstGuarded.op.entity.name,
        firstGuarded.currentVersion as number,
      );
    }
  }

  /**
   * #214: Batch INSERT + bulk re-read.
   * N × (INSERT+SELECT) → 1 INSERT + 1 SELECT (or PG RETURNING).
   */
  /**
   * Appends the FK columns a `@ManyToOne` or owning `@OneToOne` owns but no
   * `@Column` declares, and returns the bindings {@link buildInsertRowValues}
   * needs to fill them — those columns, and the declared join columns a row
   * may leave to its relation.
   *
   * Shared by every multi-row INSERT path — they each carried a copy, and the
   * copies had drifted apart.
   */
  private appendFkInsertColumns<T>(
    entity: ClazzType<T>,
    insertableColumns: ColumnMetadata[],
    columns: Sql[],
  ): FkColumnBinding[] {
    const fkColumns: FkColumnBinding[] = [];
    const tenantColumnName = this.ctx.resolveTenantColumnName(entity);
    for (const rel of this.resolver.resolveForeignKeyRelations(entity)) {
      const keyProperties = this.keyPropertiesOf(rel, insertableColumns, tenantColumnName);
      for (const { joinColumn, part } of fkParts(rel)) {
        const declaredAt = insertableColumns.findIndex(
          (col) => col.name === joinColumn,
        );
        if (declaredAt >= 0) {
          const assertTenant =
            joinColumn === tenantColumnName
              ? (key: unknown) => this.ctx.assertSameTenant(entity, rel.propertyKey, key)
              : undefined;
          fkColumns.push({ joinColumn, relMeta: rel, part, keyProperties, declaredAt, assertTenant });
          continue;
        }
        fkColumns.push({ joinColumn, relMeta: rel, part, keyProperties });
      }
    }
    const merged = mergeSharedFkBindings(fkColumns);
    for (const fk of merged) {
      if (fk.declaredAt === undefined) columns.push(raw(this.ctx.wrap(fk.joinColumn)));
    }
    return merged;
  }

  /**
   * The properties under which a row holds the columns of `rel`'s key: the
   * one that declares the column in `columns`, or the column's own name.
   * Empty when `columns` declare none of them. A shared column and the tenant
   * column are left out: they hold a value whether or not the row has a
   * related row.
   */
  private keyPropertiesOf(
    rel: ForeignKeyRelation,
    columns: readonly ColumnMetadata[],
    tenantColumnName: string | null,
  ): string[] {
    const own = fkParts(rel)
      .filter(({ joinColumn }) => joinColumn !== tenantColumnName && !rel.sharedColumns?.has(joinColumn))
      .map(({ joinColumn }) => ({ joinColumn, column: columns.find((col) => col.name === joinColumn) }));
    if (!own.some(({ column }) => column)) return [];
    return own.map(({ joinColumn, column }) => (column ? this.ctx.propKey(column) : joinColumn));
  }

  /**
   * The discriminator an INSERT of `entity` writes, or null outside a
   * SINGLE_TABLE / JOINED hierarchy — one rule for save() and every
   * multi-row path. A caller that already read the strategy passes it in.
   */
  private insertDiscriminator<T>(
    entity: ClazzType<T>,
    strategy: InheritanceStrategy | null = this.inheritanceResolver.getStrategy(entity),
  ): { columnName: string; value: string } | null {
    if (strategy !== "SINGLE_TABLE" && strategy !== "JOINED") return null;
    const column = this.inheritanceResolver.getDiscriminatorColumn(entity);
    const value = this.inheritanceResolver.getDiscriminatorValue(entity);
    return column && value ? { columnName: column.name, value } : null;
  }

  /** {@link insertDiscriminator}, located among the columns a multi-row INSERT names. */
  private discriminatorBinding<T>(
    entity: ClazzType<T>,
    insertableColumns: ColumnMetadata[],
  ): DiscriminatorBinding | null {
    const disc = this.insertDiscriminator(entity);
    if (!disc) return null;
    const declaredAt = insertableColumns.findIndex(
      (col: ColumnMetadata) => col.name === disc.columnName,
    );
    return declaredAt >= 0 ? { ...disc, declaredAt } : disc;
  }

  /**
   * Names the discriminator on a multi-row INSERT, after the FK columns
   * {@link appendFkInsertColumns} added, unless `insertableColumns` already
   * holds it. Every row then writes the entity's value there
   * ({@link buildInsertRowValues}), as save() does.
   */
  private appendDiscriminatorInsertColumn<T>(
    entity: ClazzType<T>,
    insertableColumns: ColumnMetadata[],
    columns: Sql[],
  ): DiscriminatorBinding | null {
    const binding = this.discriminatorBinding(entity, insertableColumns);
    if (binding && binding.declaredAt === undefined) {
      columns.push(raw(this.ctx.wrap(binding.columnName)));
    }
    return binding;
  }

  /**
   * The foreign-key value an item states for one `@ManyToOne` or owning
   * `@OneToOne`, as the database holds it, or `undefined` when it states
   * nothing — the single-row INSERT leaves the column out entirely, the
   * UPDATE leaves the stored key alone, the batch paths bind NULL.
   *
   * An explicit `null` means "no parent" and wins over a stale shadow
   * property. A related instance contributes the key the join column
   * references — its primary key unless the relation names another column
   * (`references`). **A bare value is the key itself** — that case is why
   * this lives in one place: every write path carried a near-copy of this
   * chain, and three of them treated `{ author: 7 }` as nothing to write.
   * Failing that, the `${property}Id` shadow (or an explicit
   * `option.fkProperty`) is the fallback, mirroring
   * `collectFkPropertyMappings` on reads; a `null` there clears the key too.
   *
   * `part` picks the column of a key over several columns (see
   * {@link fkParts}); {@link compositeFkValue} resolves those.
   */
  private resolveFkValue(
    rel: ForeignKeyRelation,
    itemFields: EntityFields,
    part = 0,
  ): unknown {
    const relatedValue = statedRelation(itemFields, rel.propertyKey);

    if (relatedValue === null) {
      // A column the primary key or another relation's key also holds keeps
      // its value: NULL there would break that key, and a NULL in the
      // relation's other columns already leaves its foreign key unchecked.
      return rel.sharedColumns?.has(rel.joinColumns[part]?.name) ? undefined : null;
    }
    if (isCompositeJoin(rel)) {
      return this.compositeFkValue(rel, itemFields, relatedValue, part);
    }

    if (relatedValue !== undefined) {
      if (typeof relatedValue === "object") {
        const relatedKey = this.resolver.resolveReferencedColumn(
          rel.references,
          rel.getRelatedEntity(),
        );
        const key = relatedKey
          ? fieldsOf(relatedValue)[this.ctx.propKey(relatedKey)]
          : undefined;
        if (key !== undefined && key !== null) return keyParam(relatedKey!, key);
        // An object without its key yet, such as the parent a cascade is
        // saving up the stack (see keyWaitsForCascade), takes the shadow key
        // the cascade wrote for it.
        return this.shadowFkValue(rel, itemFields);
      }
      return relatedValue;
    }

    return this.shadowFkValue(rel, itemFields);
  }

  /**
   * The join columns of a JOINED child that its root's table holds for a
   * relation while the child declares them as columns of its own, for the
   * relations whose key the item states other than under the declared
   * property. Both tables have such a column. Reads of the child take the
   * root's, so the key goes there too.
   *
   * A null counts only while the declared property holds a key. A read
   * through the root takes both from the child's column, which can be NULL
   * while the root's is not.
   */
  private relatedRootKeys<T>(op: SaveOperation<T>, root: ClazzType<any>): Set<string> {
    const { entity, metadata, itemFields } = op;
    const keys = new Set<string>();
    for (const rel of this.resolver.resolveForeignKeyRelations(entity)) {
      if (isCompositeJoin(rel)) continue;
      const { joinColumn } = rel;
      if (!redeclaresRootJoinColumn(this.resolver, entity, root, joinColumn)) continue;
      const declared = declaredKeyProperty(rel.propertyKey, joinColumn, metadata.columns);
      const stated = declared ? { ...itemFields, [declared]: undefined } : itemFields;
      const key = this.resolveFkValue(rel, stated);
      if (key === undefined) continue;
      if (key === null && declared && (itemFields[declared] ?? null) === null) continue;
      keys.add(joinColumn);
    }
    return keys;
  }

  /**
   * Column `part` of a key over several columns, for a relation the item
   * does not state as `null`. A related instance contributes the value of
   * the column that part references. It gives every key column or none: an
   * instance with only part of its key would leave a partial key, which a
   * foreign key with a NULL column does not check, so it is refused. A bare
   * value cannot stand for several columns and is refused too.
   *
   * Failing a related instance with its key, the item's value under the
   * column's own name is the fallback. It stands in for the `${property}Id`
   * shadow of a single-column key: a cascade writes the parent's key there,
   * as it writes the shadow. A column the entity declares with `@Column` is
   * written through that property like any other column.
   */
  private compositeFkValue(
    rel: ForeignKeyRelation,
    itemFields: EntityFields,
    relatedValue: unknown,
    part: number,
  ): unknown {
    const ownValue = this.shadowFkValue(rel, itemFields, part);
    if (relatedValue === undefined) return ownValue;
    const RelatedEntity = rel.getRelatedEntity();
    const columns = rel.joinColumns.map((ref) => ref.name).join(", ");
    if (typeof relatedValue !== "object") {
      throw new InvalidQueryError(
        `Relation "${rel.propertyKey}" holds a foreign key over several columns (${columns}), so the ${typeof relatedValue} it received cannot stand for it.`,
        `Pass the related ${RelatedEntity.name} (an object with its key properties is enough), or null to clear the key.`,
      );
    }
    const pairs = this.resolver.resolveJoinColumnPairs(rel, RelatedEntity) ?? [];
    const related = fieldsOf(relatedValue);
    const keys = pairs.map((pair) => keyParam(pair.referenced, related[this.ctx.propKey(pair.referenced)]));
    const given = keys.filter((key) => key !== undefined && key !== null).length;
    if (given === 0) return ownValue;
    if (given < keys.length) {
      const missing = pairs
        .filter((_, i) => keys[i] === undefined || keys[i] === null)
        .map((pair) => `"${this.ctx.propKey(pair.referenced)}"`);
      throw new InvalidQueryError(
        `Relation "${rel.propertyKey}" holds a foreign key over several columns (${columns}), but the related ${RelatedEntity.name} gives no value for ${missing.join(", ")}.`,
        "A foreign key with a NULL column is not checked, so a partial key would be stored as it is. Set every key property of the related entity, or pass null to clear the key.",
      );
    }
    // Every shared column is checked, whichever part is read: a path that
    // takes a declared column's own value never reads that part.
    keys.forEach((key, at) => this.resolver.assertSharedKeyAgrees(rel, at, key, itemFields));
    return keys[part];
  }

  /**
   * The value an INSERT binds for an undeclared join column. Its relations
   * are the binding's and those whose key holds the same column
   * ({@link FkColumnBinding.alsoHeldBy}). One with a related row goes before
   * one that left only its key on the row. Every relation is resolved, so
   * each one's check of a shared column runs.
   */
  private fkBindingValue(fk: FkColumnBinding, itemFields: EntityFields): unknown {
    const values = [fk, ...(fk.alsoHeldBy ?? [])].map(({ relMeta, part, keyProperties = [] }) => ({
      related: (statedRelation(itemFields, relMeta.propertyKey) ?? null) !== null,
      value: isEmptyBesideKey(relMeta, itemFields, keyProperties)
        ? this.shadowFkValue(relMeta, itemFields, part)
        : this.resolveFkValue(relMeta, itemFields, part),
    }));
    const given = values.filter(({ value }) => value !== undefined);
    return (given.find(({ related }) => related) ?? given[0])?.value;
  }

  /** The value an item states for a relation's key under its {@link shadowField}. */
  private shadowFkValue(rel: ForeignKeyRelation, itemFields: EntityFields, part = 0): unknown {
    const property = shadowField(rel, itemFields, part);
    return carriedParam(rel, property, itemFields[property]);
  }

  /**
   * The value a row of a multi-row INSERT writes for a column the statement
   * names but the row leaves out: the column's default, which the same row
   * gets from a single-row INSERT. PostgreSQL and MySQL say DEFAULT. SQLite
   * has no DEFAULT inside VALUES, so the declared default is written out, or
   * NULL when none is declared.
   */
  private omittedColumnValue(col: ColumnMetadata): unknown {
    if (!this.ctx.isSqlite()) return raw("DEFAULT");
    const declared = col.options?.default;
    return declared === undefined ? null : raw(renderDefaultValue(declared));
  }

  /**
   * One INSERT row: the declared column values with write transforms applied
   * (`@Column` transformer.to, registered ColumnType transformers, and the
   * mandatory JSON stringify — reads apply transformer.from either way),
   * followed by the FK columns {@link appendFkInsertColumns} added, then the
   * discriminator. The key a row's relation states replaces the value of its
   * declared join column, as in save(). A batch mixing `{ author }` and
   * `{ authorId }` rows names the column for every row.
   */
  private buildInsertRowValues(
    insertableColumns: ColumnMetadata[],
    fkColumns: FkColumnBinding[],
    itemFields: EntityFields,
    site: string,
    discriminator: DiscriminatorBinding | null,
  ): RawValue[] {
    const rowValues: RawValue[] = bindParams(
      insertableColumns.map((col) => {
        const value = itemFields[this.ctx.propKey(col)];
        if (value === undefined) return this.omittedColumnValue(col);
        // A raw `sql` fragment stands for an expression the database
        // evaluates (NOW(), a sequence call), so it is spliced as written.
        // Running it through the column transformer would serialize the
        // fragment object itself — a JSON column would store "{}".
        return isSqlFragment(value)
          ? value
          : this.ctx.applyWriteTransform(col, value, site);
      }),
    );
    for (const fk of fkColumns) {
      if (fk.declaredAt === undefined) {
        const fkValue = this.fkBindingValue(fk, itemFields);
        rowValues.push(fkValue === undefined ? null : bindParam(fkValue));
        continue;
      }
      if (fk.assertTenant) {
        fk.assertTenant(this.resolveFkValue(fk.relMeta, itemFields, fk.part));
        continue;
      }
      const property = this.ctx.propKey(insertableColumns[fk.declaredAt]);
      if (!this.takesRelatedKey(fk.relMeta, fk.part, itemFields, property)) continue;
      if (isEmptyBesideKey(fk.relMeta, itemFields, fk.keyProperties ?? [])) continue;
      const fkValue = this.resolveFkValue(fk.relMeta, itemFields, fk.part);
      if (fkValue === undefined) continue;
      rowValues[fk.declaredAt] = bindParam(fkValue);
    }
    if (discriminator?.declaredAt !== undefined) {
      rowValues[discriminator.declaredAt] = bindParam(discriminator.value);
    } else if (discriminator) {
      rowValues.push(bindParam(discriminator.value));
    }
    return rowValues;
  }

  /**
   * beforeInsert hooks, events and subscribers for a whole batch, followed by
   * the tenant column — applied after user hooks, which may want to inspect
   * the item as the caller built it.
   */
  private async emitBatchBeforeInsert<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): Promise<void> {
    await this.emitPerItem(entity, items, "beforeInsert");

    if (this.ctx.getTenantColumnConfig()) {
      for (const item of items) {
        this.ctx.applyTenantColumnOnInsert(entity, item);
      }
    }
  }

  /**
   * The columns a multi-row INSERT names.
   *
   * Generated and auto-managed columns are always named so their values can
   * be filled in; a plain column that **no** item provides is left out so the
   * database DEFAULT applies (#368). Mixed batches keep one shared column
   * set, and an item missing that column writes its default there
   * ({@link omittedColumnValue}).
   */
  private selectBatchInsertColumns<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): ColumnMetadata[] {
    const computedCols = this.ctx.getComputedColumnNames(entity);
    const createTsCol = this.resolver.getCreateTimestampColumn(entity);
    const updateTsCol = this.resolver.getUpdateTimestampColumn(entity);
    const versionCol = this.resolver.getVersionColumn(entity);

    return metadata.columns.filter((col) => {
      if (computedCols.has(col.name)) return false;
      if (col.options?.autoIncrement) return false;
      // PostgreSQL uuid: rely on the DB DEFAULT
      if (col.options?.generationStrategy === "uuid" && this.ctx.isPostgres()) return false;
      const strategy = col.options?.generationStrategy;
      if (strategy === "uuid" || strategy === "uuid-v7") return true;
      if (
        col.name === createTsCol ||
        col.name === updateTsCol ||
        col.name === versionCol
      ) {
        return true;
      }
      return items.some(
        (item) => fieldsOf(item)[this.ctx.propKey(col)] !== undefined,
      );
    });
  }

  /**
   * Fills the values the ORM generates rather than the caller: client-side
   * UUIDs, `@CreateTimestamp` / `@UpdateTimestamp`, and the `@Version` seed.
   * All of them are written onto the items given — the caller's own rows for
   * saveMany() and the insertMany() family, so those carry what was
   * persisted; copies for the upsert family (see {@link seededUpsertRows}).
   *
   * Every write goes through the property key. The timestamp and version
   * resolvers return DB column names (the naming strategy rewrites them), but
   * VALUES bind from the property key — writing `item[columnName]` would add
   * a bogus property and leave the real column NULL.
   */
  private applyBatchGeneratedValues<T>(
    entity: ClazzType<T>,
    insertableColumns: ColumnMetadata[],
    items: Partial<T>[],
  ): void {
    const createTsCol = this.resolver.getCreateTimestampColumn(entity);
    const updateTsCol = this.resolver.getUpdateTimestampColumn(entity);
    const versionCol = this.resolver.getVersionColumn(entity);
    const now = new Date();

    const columnNamed = (name: string | null) =>
      name ? insertableColumns.find((c) => c.name === name) : undefined;
    const createTsColumn = columnNamed(createTsCol);
    const updateTsColumn = columnNamed(updateTsCol);
    const versionColumn = columnNamed(versionCol);

    const generatedColumns = insertableColumns
      .filter((col) => this.isClientGenerated(col))
      .map((col) => ({ col, holders: this.keyHolders(entity, col.name) }));

    for (const item of items) {
      const itemFields = fieldsOf(item);

      for (const { col, holders } of generatedColumns) {
        if (itemFields[this.ctx.propKey(col)] != null) continue;
        // A key that a relation holds too is the related row's.
        const related = this.relatedKey(holders, this.ctx.propKey(col), itemFields);
        if (related !== undefined && !isSqlFragment(related)) {
          itemFields[this.ctx.propKey(col)] = carriedKeyValue(entity, col, related);
          continue;
        }
        itemFields[this.ctx.propKey(col)] =
          col.options?.generationStrategy === "uuid" ? randomUUID() : generateUUIDv7();
      }

      for (const col of [createTsColumn, updateTsColumn]) {
        if (col && itemFields[this.ctx.propKey(col)] == null) {
          itemFields[this.ctx.propKey(col)] = now;
        }
      }

      if (versionColumn && itemFields[this.ctx.propKey(versionColumn)] == null) {
        itemFields[this.ctx.propKey(versionColumn)] = 1;
      }
    }
  }

  /**
   * The multi-row INSERT statement, plus whether it took the all-default
   * shape.
   *
   * #373: when every insertable column is omitted for every item and there
   * are no FK columns, there is nothing to name. `() VALUES (), ()` is valid
   * only on the MySQL family and sql-template-tag's join() rejects empty
   * arrays, so each dialect gets its own form: PostgreSQL names the PK and
   * emits DEFAULT per row, SQLite falls back to single-row `DEFAULT VALUES`
   * (executed once per item in {@link executeBatchInsert}).
   */
  private buildBatchInsertStatement<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    pk: ColumnMetadata,
    insertableColumns: ColumnMetadata[],
    items: Partial<T>[],
  ): { insertSql: Sql; allDefaultRow: boolean } {
    const columns = insertableColumns.map((col) => raw(this.ctx.wrap(col.name)));
    const fkColumns = this.appendFkInsertColumns(
      entity,
      insertableColumns,
      columns,
    );
    const discriminator = this.appendDiscriminatorInsertColumn(
      entity,
      insertableColumns,
      columns,
    );

    const allDefaultRow = columns.length === 0;

    const valueRows: Sql[] = allDefaultRow
      ? []
      : items.map((item) => {
          const rowValues = this.buildInsertRowValues(
            insertableColumns,
            fkColumns,
            fieldsOf(item),
            "saveMany()",
            discriminator,
          );
          return sql`(${join(rowValues, ", ")})`;
        });

    if (allDefaultRow && this.ctx.isPostgres()) {
      columns.push(raw(this.ctx.wrap(pk.name)));
      for (let i = 0; i < items.length; i++) {
        valueRows.push(sql`(${raw("DEFAULT")})`);
      }
    }

    // RETURNING * where the driver supports it (PostgreSQL all versions,
    // MariaDB 10.5+), so the rows come back without a second read.
    const useReturning = this.supportsInsertReturning();
    const returningSql = useReturning ? raw(` RETURNING *`) : raw("");

    const table = raw(this.ctx.wrapTable(metadata.name));
    if (allDefaultRow && this.ctx.isMySqlFamily()) {
      const emptyRows = items.map(() => "()").join(", ");
      return {
        insertSql: sql`INSERT INTO ${table} ${raw(`() VALUES ${emptyRows}`)}${returningSql}`,
        allDefaultRow,
      };
    }
    if (allDefaultRow && this.ctx.isSqlite()) {
      return {
        insertSql: sql`INSERT INTO ${table} ${raw("DEFAULT VALUES")}`,
        allDefaultRow,
      };
    }
    return {
      insertSql: sql`INSERT INTO ${table} (${join(columns, ", ")}) VALUES ${join(valueRows, ", ")}${returningSql}`,
      allDefaultRow,
    };
  }

  /**
   * Runs the batch INSERT under query tracking.
   *
   * SQLite has no DEFAULT keyword inside VALUES, so the all-default shape is
   * a single-row statement executed once per item; each rowid is kept for
   * exact PK assignment rather than derived from a range.
   */
  private async executeBatchInsert<T>(
    entity: ClazzType<T>,
    insertSql: Sql,
    items: Partial<T>[],
    allDefaultRow: boolean,
    session: TransactionSessionManager,
  ): Promise<{
    queryResult: DriverExecResult;
    sqliteDefaultRowIds: number[] | null;
  }> {
    this.ctx.beginTrackQuery();
    const queryStart = Date.now();
    const track = () =>
      this.ctx.trackQuery(
        entity.name,
        insertSql.text ?? String(insertSql),
        Date.now() - queryStart,
      );

    if (allDefaultRow && this.ctx.isSqlite()) {
      const sqliteDefaultRowIds: number[] = [];
      for (let i = 0; i < items.length; i++) {
        const res = await session.query(insertSql);
        sqliteDefaultRowIds.push(Number(sqliteRunResult(res)?.lastInsertRowid));
      }
      track();
      return { queryResult: { results: [], fields: [] }, sqliteDefaultRowIds };
    }

    const queryResult = (await session.query(insertSql)) as DriverExecResult;
    track();
    return { queryResult, sqliteDefaultRowIds: null };
  }

  /**
   * The saved entities and their keys as the database holds them, in the
   * order the items were passed.
   *
   * A driver that returned the rows lets them deserialize directly; otherwise
   * the primary keys are derived per dialect (RETURNING rows, the MySQL
   * `insertId` range, SQLite rowids, or client-generated UUIDs) and re-read in
   * one `WHERE pk IN (...)`. An entity with eager relations always takes the
   * re-read, since RETURNING carries only the inserted table's columns.
   */
  private async collectBatchInsertResults<T>(
    entity: ClazzType<T>,
    pk: ColumnMetadata,
    items: Partial<T>[],
    queryResult: DriverExecResult,
    sqliteDefaultRowIds: number[] | null,
    session: TransactionSessionManager,
  ): Promise<{ rows: InstanceType<ClazzType<T>>[]; keys: unknown[] }> {
    const hasAutoIncrementPk = pk.options?.autoIncrement === true;
    const useReturning = this.supportsInsertReturning();
    const insertedRows = resultRows(queryResult);

    if (useReturning && insertedRows.length > 0 && !this.ctx.hasEagerRelations(entity)) {
      // #369: ResultTransformer maps DB column names → property keys.
      const rows = ResultTransformerFactory.create().toEntities(entity, {
        results: this.returnedRows(entity, insertedRows),
        fields: [],
      }) as InstanceType<ClazzType<T>>[];
      return { rows, keys: insertedRows.map((row) => row[pk.name]) };
    }

    let pkValues: unknown[];
    // The range of keys a batch derives is counted in BigInt. A driver gives
    // those a number can hold as one.
    const driverKey = (value: unknown) =>
      typeof value === "bigint" && (pk.options?.type !== "bigint" || Number.isSafeInteger(Number(value)))
        ? Number(value)
        : value;
    const given = (values: unknown[]) => values.map((value) => carriedKeyValue(entity, pk, driverKey(value)));
    if (useReturning && insertedRows.length > 0) {
      pkValues = given(insertedRows.map((row) => row[pk.name]));
    } else if (this.ctx.isMySqlFamily() && hasAutoIncrementPk) {
      // mysql2 hands an insertId beyond ±2^53 over as a string
      // (supportBigNumbers); BigInt arithmetic keeps the derived range exact.
      const firstId = BigInt(okPacket(queryResult)?.insertId ?? 0);
      pkValues = given(items.map((_, i) => firstId + BigInt(i)));
    } else if (this.ctx.isSqlite() && hasAutoIncrementPk) {
      if (sqliteDefaultRowIds) {
        pkValues = given(sqliteDefaultRowIds);
      } else {
        const lastId = BigInt(sqliteRunResult(queryResult)?.lastInsertRowid ?? 0);
        pkValues = given(items.map((_, i) => lastId - BigInt(items.length) + 1n + BigInt(i)));
      }
    } else {
      // UUID — use client-generated PK values
      pkValues = items.map((item) => fieldsOf(item)[this.ctx.propKey(pk)]);
    }
    const saved = convertsOnReadOnly(pk)
      ? await this.readOneByOne(entity, pk, pkValues, session)
      : await this.readAtOnce(entity, pk, pkValues, session);
    const missing = saved.filter((row) => row === undefined).length;
    if (missing > 0) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `saveMany(${entity.name}) inserted ${items.length} rows but could not read back ` +
          `${missing} of them by their derived primary keys.`,
        "The keys are derived from the driver's insert result; on MySQL this assumes " +
          "auto_increment_increment = 1.",
      );
    }
    return { rows: saved as InstanceType<ClazzType<T>>[], keys: pkValues.map((id) => keyParam(pk, id)) };
  }

  /** The rows of `pkValues`, in order, from one SELECT. Undefined for a key without a row. */
  private async readAtOnce<T>(
    entity: ClazzType<T>,
    pk: ColumnMetadata,
    pkValues: unknown[],
    session: TransactionSessionManager,
  ): Promise<(T | undefined)[]> {
    // withDeleted: a row inserted with its @DeletedAt already set is still
    // one of the saved entities.
    const rows = await this.storedRows(
      entity,
      { where: whereByProps<T>({ [this.ctx.propKey(pk)]: pkValues }), withDeleted: true },
      session,
    );
    // Matched back by value: an item may state its key in another form than
    // the read gives it, and a date or bytes are a new object.
    const keyOf = (value: unknown) => relationKeyOf([storedKeyValue(pk, value)], [pk]);
    const byKey = new Map(rows.map((row) => [keyOf(fieldsOf(row)[this.ctx.propKey(pk)]), row]));
    return pkValues.map((id) => byKey.get(keyOf(id)));
  }

  /**
   * As {@link readAtOnce}, for a key that reads convert and writes do not
   * convert back: two keys may convert to one value, so the rows of one
   * SELECT cannot be told apart.
   */
  private async readOneByOne<T>(
    entity: ClazzType<T>,
    pk: ColumnMetadata,
    pkValues: unknown[],
    session: TransactionSessionManager,
  ): Promise<(T | undefined)[]> {
    const rows: (T | undefined)[] = [];
    for (const key of pkValues) {
      const where = whereKey<T>({ [this.ctx.propKey(pk)]: key });
      rows.push((await this.storedRow(entity, { where, withDeleted: true }, session)) ?? undefined);
    }
    return rows;
  }

  /** afterInsert hooks, events and subscribers for a whole batch. */
  private async emitBatchAfterInsert<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): Promise<void> {
    await this.emitPerItem(entity, items, "afterInsert");
  }

  /**
   * For each item in turn: its `event` hooks, the `event` listeners, then
   * the subscribers. Which of the three exist is asked once for the batch,
   * so a batch with none of them does no per-item work.
   */
  private async emitPerItem<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    event: "beforeInsert" | "afterInsert",
  ): Promise<void> {
    const hooks = this.cascadeHandler.hasHooks(entity, event);
    const listeners = this.eventEmitter.hasListeners(event);
    const subscribers = this.ctx.hasSubscriberFor(entity, event);
    if (!hooks && !listeners && !subscribers) return;
    for (const item of items) {
      if (hooks) await this.cascadeHandler.runHooks(entity, item, event);
      if (listeners) await this.eventEmitter.emit(event, { entity, data: item });
      if (subscribers) {
        await this.ctx.notifySubscribers(entity, event, {
          entity: item,
          manager: this.ctx.getManager(),
        } as InsertEvent<T>);
      }
    }
  }

  private async saveManyBatchInsert<T>(
    entity: ClazzType<T>,
    pk: ColumnMetadata,
    items: Partial<T>[],
    session: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    const metadata = this.resolver.resolveEntityMetadata(entity)!;

    await this.emitBatchBeforeInsert(entity, items);

    const insertableColumns = this.selectBatchInsertColumns(
      entity,
      metadata,
      items,
    );
    this.applyBatchGeneratedValues(entity, insertableColumns, items);

    const { insertSql, allDefaultRow } = this.buildBatchInsertStatement(
      entity,
      metadata,
      pk,
      insertableColumns,
      items,
    );

    const { queryResult, sqliteDefaultRowIds } = await this.executeBatchInsert(
      entity,
      insertSql,
      items,
      allDefaultRow,
      session,
    );

    const { rows: results, keys } = await this.collectBatchInsertResults(
      entity,
      pk,
      items,
      queryResult,
      sqliteDefaultRowIds,
      session,
    );

    // As save() does: the generated keys are written back onto the caller's
    // objects, then the OneToMany cascade runs, then afterInsert. A cascaded
    // row may refer to any of the items.
    const pkProp = this.ctx.propKey(pk);
    const givenKeys = items.map((_, i) => (results[i] ? fieldsOf(results[i])[pkProp] : undefined));
    const assignKey = (i: number) => this.assignGeneratedPk(items[i], pkProp, givenKeys[i]);
    const cascade = async (i: number) => {
      if (givenKeys[i] === undefined) return;
      const stored = hasCustomRead(pk) ? keys[i] : keyParam(pk, givenKeys[i]);
      await this.cascadeHandler.cascadeSaveOneToMany(entity, items[i], stored, session);
    };
    if (givenKeys.some((key, i) => keyWaitsForCascade(pk, keys[i], key))) {
      for (let i = 0; i < items.length; i++) {
        await cascade(i);
        assignKey(i);
      }
    } else {
      items.forEach((_, i) => assignKey(i));
      await this.cascadeHandler.withinStoredBatch(entity, items, results, async () => {
        for (let i = 0; i < items.length; i++) await cascade(i);
      });
    }

    await this.emitBatchAfterInsert(entity, items);

    return results;
  }

  /**
   * The values a bulk INSERT fills in rather than the caller: the tenant
   * column, then everything {@link applyBatchGeneratedValues} seeds —
   * client-side UUID keys, `@CreateTimestamp` / `@UpdateTimestamp` and the
   * `@Version` seed. They are written onto the items themselves, so the rows
   * the caller passed in carry what was persisted.
   *
   * The managed columns are found through their decorators, never by column
   * type: a plain `datetime` column the item left unset stays NULL (as it
   * does through save()), and a `timestamptz` timestamp is still stamped.
   */
  private applyBulkInsertDefaults<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): void {
    if (this.ctx.getTenantColumnConfig()) {
      for (const item of items) {
        this.ctx.applyTenantColumnOnInsert(entity, item);
      }
    }

    this.applyBatchGeneratedValues(entity, metadata.columns, items);
  }

  /**
   * The columns a bulk INSERT names: computed columns never, an
   * auto-increment PK only when *every* item states a value for it (a mixed
   * batch would otherwise bind NULL over the sequence), and any other column
   * when at least one item provides it — a column no item provides is left
   * out so the DB DEFAULT applies, as in saveMany() (#368). Items missing a
   * named column write its default ({@link omittedColumnValue}).
   *
   * Runs after {@link applyBulkInsertDefaults}, so the tenant column and the
   * seeded managed columns always count as provided. When nothing at all is
   * provided — no declared column and no `@ManyToOne` key — the full declared
   * column set is kept, each row writing every column's default: a multi-row
   * INSERT has no portable all-defaults form.
   */
  private selectBulkInsertColumns<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): ColumnMetadata[] {
    const computedCols = this.ctx.getComputedColumnNames(entity);
    const declared = metadata.columns.filter((column: ColumnMetadata) => {
      if (computedCols.has(column.name)) return false;
      const isAutoIncrement = column.options?.autoIncrement;
      if (!isAutoIncrement) return true;
      return items.every((item) => {
        const value = fieldsOf(item)[this.ctx.propKey(column)];
        return value !== null && value !== undefined;
      });
    });
    const provided = declared.filter((column: ColumnMetadata) =>
      items.some((item) => fieldsOf(item)[this.ctx.propKey(column)] !== undefined),
    );
    return provided.length > 0 || this.statesAnyForeignKey(entity, items)
      ? provided
      : declared;
  }

  /**
   * Whether any item states a value for one of the entity's `@ManyToOne` /
   * owning `@OneToOne` keys.
   */
  private statesAnyForeignKey<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): boolean {
    return this.resolver
      .resolveForeignKeyRelations(entity)
      .some((rel) =>
        items.some((item) =>
          fkParts(rel).some(
            ({ part }) => this.resolveFkValue(rel, fieldsOf(item), part) !== undefined,
          ),
        ),
      );
  }

  /**
   * Whether `entity` is a child of a JOINED (table-per-type) hierarchy, whose
   * columns span the root's table and its own.
   */
  private isJoinedChild<T>(entity: ClazzType<T>): boolean {
    return (
      this.inheritanceResolver.getStrategy(entity) === "JOINED" &&
      this.inheritanceResolver.isChildEntity(entity)
    );
  }

  /**
   * The multi-row and upsert INSERT paths write a single table; only save()
   * splits a JOINED child between the root's table and its own. Written here,
   * a child's columns would all land in the child table — an error when a
   * root column is named, and otherwise a child row attached to whichever
   * root row happens to share its id.
   */
  private assertNotJoinedChild<T>(entity: ClazzType<T>, method: string): void {
    if (!this.isJoinedChild(entity)) return;
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `${method}() cannot write '${entity.name}': it is a child of a JOINED (table-per-type) hierarchy, ` +
        `whose columns span the root table and its own, and ${method}() writes a single table.`,
      `Use em.save(${entity.name}, row) for each row; save() inserts the root and child rows together.`,
    );
  }

  /** {@link rowRunsOf}, refused before any row is written when one is a JOINED child. */
  private singleTableRuns<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    method: string,
  ): RowRun<T, Partial<T>>[] {
    const runs = rowRunsOf(entity, items);
    for (const { rowClass } of runs) this.assertNotJoinedChild(rowClass, method);
    return runs;
  }

  /** The column list and one VALUES row per item, FK columns and the discriminator appended. */
  private buildBulkInsertRows<T>(
    entity: ClazzType<T>,
    insertableColumns: ColumnMetadata[],
    items: Partial<T>[],
    site: string,
    defaultedColumns: string[] = [],
  ): { columns: Sql[]; valueRows: Sql[] } {
    const columns = insertableColumns.map((column) =>
      raw(this.ctx.wrap(column.name)),
    );
    const fkColumns = this.appendFkInsertColumns(
      entity,
      insertableColumns,
      columns,
    );
    const discriminator = this.appendDiscriminatorInsertColumn(
      entity,
      insertableColumns,
      columns,
    );
    const trailing = this.unlistedColumns(columns, defaultedColumns);
    columns.push(...trailing.map((wrapped) => raw(wrapped)));
    const valueRows = items.map((item) => {
      const rowValues = this.buildInsertRowValues(
        insertableColumns,
        fkColumns,
        fieldsOf(item),
        site,
        discriminator,
      );
      rowValues.push(...trailing.map(() => raw("DEFAULT")));
      return sql`(${join(rowValues, ", ")})`;
    });
    return { columns, valueRows };
  }

  /**
   * The wrapped names of `names` the column list does not already hold.
   * Compared without case, as MySQL — the only dialect that asks — compares
   * column names.
   */
  private unlistedColumns(columns: Sql[], names: string[]): string[] {
    if (names.length === 0) return [];
    const listed = new Set(columns.map((column) => column.sql.toLowerCase()));
    return names
      .map((name) => this.ctx.wrap(name))
      .filter((wrapped) => !listed.has(wrapped.toLowerCase()));
  }

  /**
   * Whether the driver can hand back the rows an INSERT wrote. The
   * INSERT-specific capability comes first (MariaDB supports INSERT RETURNING
   * without full RETURNING); the generic flag covers drivers that do not
   * distinguish the two.
   */
  private supportsInsertReturning(): boolean {
    return (
      (typeof this.driver?.supportsInsertReturning === "function" &&
        this.driver.supportsInsertReturning()) ||
      (typeof this.driver?.supportsReturning === "function" &&
        this.driver.supportsReturning())
    );
  }

  /**
   * Resolves an {@link InsertBuilderSpec} down to the pieces
   * {@link DmlSqlBuilder.buildInsertOnConflictSql} needs: the named columns,
   * the rows (VALUES tuples, or the query of an `INSERT … SELECT`), the
   * wrapped conflict target and the rendered DO UPDATE assignments.
   */
  private prepareBuilderInsert<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    spec: InsertBuilderSpec<T>,
    guard: UpsertConflictGuard | null,
  ): {
    columns: Sql[];
    rows: InsertRows;
    conflictColumns: string[];
    action: InsertConflictAction;
  } {
    this.assertNotJoinedChild(entity, "createInsertBuilder");
    const { columns, rows } = spec.source
      ? this.builderSelectRows(entity, metadata, spec.source, spec.action)
      : this.builderValueRows(entity, metadata, spec);

    return {
      columns,
      rows,
      conflictColumns: this.resolveConflictColumns(entity, metadata, spec),
      action: this.renderConflictAction(entity, metadata, spec.action, guard),
    };
  }

  /**
   * The column list and VALUES tuples of a builder INSERT.
   *
   * The defaults (`applyBulkInsertDefaults`) mutate the caller's rows, which
   * is why this runs inside the transaction on the execute path and on a
   * copy nowhere else — `insertMany()` has always behaved that way and the
   * builder is documented to match it.
   */
  private builderValueRows<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    spec: InsertBuilderSpec<T>,
  ): { columns: Sql[]; rows: InsertRows } {
    const items = spec.items as Partial<T>[];
    this.applyBulkInsertDefaults(entity, metadata, items);

    const insertableColumns = this.selectBulkInsertColumns(
      entity,
      metadata,
      items,
    );
    // MySQL 8.0.19+ reads the proposed row through a row alias that holds
    // only the listed columns; `VALUES(col)` and `EXCLUDED.col` read an
    // unlisted one as its default, so the alias gets it listed as DEFAULT.
    const defaultedColumns =
      spec.action.kind === "update" &&
      this.dmlSqlBuilder.readsProposedRowByAlias()
        ? (spec.action.proposedColumns ?? [])
        : [];
    const { columns, valueRows } = this.buildBulkInsertRows(
      entity,
      insertableColumns,
      items,
      "createInsertBuilder()",
      defaultedColumns,
    );
    return { columns, rows: { valueRows } };
  }

  /**
   * The column list and SELECT of an `INSERT … SELECT`: the columns the
   * query fills by position, then the ones the ORM fills itself, whose
   * values are appended to the query's select list — unlisted
   * `@CreateTimestamp` / `@UpdateTimestamp` / `@Version` columns seeded as
   * `insertMany()` seeds them, the tenant column and the STI discriminator.
   *
   * The selected values never leave the database, so no write transformer
   * applies to them; the appended ones go through it as in a VALUES row.
   */
  private builderSelectRows<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    source: InsertSelectSource,
    action: ConflictAction,
  ): { columns: Sql[]; rows: InsertRows } {
    const site = "createInsertBuilder().values(columns, query)";
    const listed: string[] = [];
    for (const property of source.properties) {
      const columnName = this.insertSelectColumn(entity, metadata, property, site);
      if (listed.includes(columnName)) {
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `${site}: '${property}' writes the column '${columnName}', which another of the columns already writes.`,
        );
      }
      listed.push(columnName);
    }

    this.assertSelectSuppliesGeneratedKeys(entity, metadata, listed, site);

    const filled: Array<{ alias: string; value: RawValue }> = [];
    const fill = (columnName: string, value: unknown) => {
      const column = metadata.columns.find(
        (col: ColumnMetadata) => col.name === columnName,
      );
      filled.push({
        alias: columnName,
        value: (column
          ? this.ctx.applyWriteTransform(column, value, site)
          : value) as RawValue,
      });
    };

    const now = new Date();
    const seeded: Array<[string | null, unknown]> = [
      [this.resolver.getCreateTimestampColumn(entity), now],
      [this.resolver.getUpdateTimestampColumn(entity), now],
      [this.resolver.getVersionColumn(entity), 1],
    ];
    for (const [columnName, value] of seeded) {
      if (columnName && !listed.includes(columnName)) fill(columnName, value);
    }

    const tenantColumn = this.ctx.getTenantColumnConfig()
      ? this.ctx.resolveTenantColumnName(entity)
      : null;
    if (tenantColumn) {
      this.assertNotSelected(entity, listed, tenantColumn, "the tenant column", site);
      // The same context check and value a VALUES row gets.
      const probe: Record<string, unknown> = {};
      this.ctx.applyTenantColumnOnInsert(entity, probe as Partial<T>);
      fill(tenantColumn, Object.values(probe)[0]);
    }

    const discriminator = this.insertDiscriminator(entity);
    if (discriminator) {
      this.assertNotSelected(
        entity,
        listed,
        discriminator.columnName,
        "the discriminator",
        site,
      );
      filled.push({ alias: discriminator.columnName, value: discriminator.value });
    }

    const written = [...listed, ...filled.map((f) => f.alias)];
    // A VALUES row reads an unwritten column as its default, but from a
    // query that is a slip, not an intent — and MySQL 8.0.19+ cannot read
    // it at all (the derived table holds only the written columns).
    const unwritten =
      action.kind === "update"
        ? (action.proposedColumns ?? []).find((c) => !written.includes(c))
        : undefined;
    if (unwritten !== undefined) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `${site}: the conflict action reads '${unwritten}' from the proposed row, which this INSERT … SELECT does not write. ` +
          `Add it to the columns and the query's select list, or read the stored row instead.`,
      );
    }

    return {
      columns: written.map((name) => raw(this.ctx.wrap(name))),
      rows: { query: source.query.toInsertSource(filled) },
    };
  }

  /**
   * The DB column an `INSERT … SELECT` column names: a declared column, or
   * the join column of a relation that owns a foreign key.
   */
  private insertSelectColumn<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    property: string,
    site: string,
  ): string {
    const column = metadata.columns.find(
      (col: ColumnMetadata) => this.ctx.propKey(col) === property,
    );
    // Not every registration path lists a computed column among the columns.
    if (this.ctx.getComputedColumnNames(entity).has(column?.name ?? property)) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `${site}: '${entity.name}.${property}' is a computed column, which no INSERT writes.`,
      );
    }
    if (column) return column.name;
    const relation = this.resolver
      .resolveForeignKeyRelations(entity)
      .find((rel) => rel.propertyKey === property);
    if (relation && isCompositeJoin(relation)) {
      const columns = relation.joinColumns.map((ref) => ref.name).join(", ");
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `${site}: '${entity.name}.${property}' holds a foreign key over several columns (${columns}), which one selected expression cannot fill. Declare a @Column for each of them and list those.`,
      );
    }
    if (relation) return relation.joinColumn;
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `${site}: '${property}' is not a column of ${entity.name}, nor a relation that owns a foreign key.`,
    );
  }

  /** Rejects a column the ORM writes itself in an `INSERT … SELECT` column list. */
  private assertNotSelected<T>(
    entity: ClazzType<T>,
    listed: string[],
    columnName: string,
    role: string,
    site: string,
  ): void {
    if (!listed.includes(columnName)) return;
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `${site}: '${columnName}' is ${role} of ${entity.name}, which the ORM writes itself — ` +
        `a query could select any value for it. Leave it out of the columns.`,
    );
  }

  /**
   * A key the ORM generates for each row (`uuid`, `uuid-v7`) has no row to
   * be generated for in an `INSERT … SELECT`, so the query must select it.
   * PostgreSQL's `uuid` keys are the exception: their column DEFAULT
   * generates them.
   */
  private assertSelectSuppliesGeneratedKeys<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    listed: string[],
    site: string,
  ): void {
    for (const column of metadata.columns) {
      const strategy = column.options?.generationStrategy;
      if (strategy !== "uuid" && strategy !== "uuid-v7") continue;
      if (listed.includes(column.name)) continue;
      if (strategy === "uuid" && this.ctx.isPostgres()) continue;
      const property = this.ctx.propKey(column);
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `${site}: ${entity.name}.${property} is a ${strategy} key the ORM generates for each row, ` +
          `and an INSERT … SELECT has no rows to generate it for.`,
        `Select a key in the query and add '${property}' to the columns.`,
      );
    }
  }

  /**
   * The wrapped conflict-target columns: the properties the builder named,
   * or the primary key when it named none.
   *
   * An entity with neither is an error only where the target is actually
   * emitted — MySQL has no conflict target, and a constraint name replaces
   * the column list — so the check is deferred to the dialect layer by
   * returning an empty list here.
   */
  private resolveConflictColumns<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    spec: InsertBuilderSpec<T>,
  ): string[] {
    if (spec.target?.constraintName) return [];

    const properties = spec.target?.properties ?? [];
    if (properties.length > 0) {
      return this.conflictColumnNames(entity, metadata, properties, "onConflict").map(
        (name) => this.ctx.wrap(name),
      );
    }

    const pkColumns = metadata.columns
      .filter((col: ColumnMetadata) => col.options?.primary)
      .map((col: ColumnMetadata) => col.name);
    if (pkColumns.length === 0 && spec.action.kind !== "none") {
      throw new PrimaryKeyNotFoundError(entity.name);
    }
    return pkColumns.map((name) => this.ctx.wrap(name));
  }

  /** The DB column a property maps to, falling back to the property name. */
  /**
   * The DB columns a conflict target names. An entry is a property key — a
   * `@Column` property, a `@ManyToOne` / `@OneToOne` FK shadow property or
   * the relation property itself, mapped through the NamingStrategy as the
   * payload's keys are — or the DB column itself. A name that is neither
   * throws `InvalidQueryError` with the closest column; it used to reach the
   * database verbatim, or on MySQL, whose statement names no target, to be
   * ignored.
   */
  private conflictColumnNames<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    names: readonly string[],
    clause: IdentifierClause,
  ): string[] {
    const propertyToColumn = this.keyColumnMap(entity, metadata);
    const scope = buildColumnNameScope({
      entityName: entity.name,
      columns: metadata.columns,
      propertyToColumn,
      computedColumns: this.ctx.getComputedColumnNames(entity),
    });
    return names.map((name) => {
      assertKnownColumn(name, clause, scope);
      return propertyToColumn.get(name) ?? name;
    });
  }

  /**
   * The names a conflict target or a `@UniqueIndex` may use for a column:
   * the property map, plus each `@ManyToOne` / owning `@OneToOne` relation
   * name for its join column.
   */
  private keyColumnMap<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
  ): Map<string, string> {
    return withRelationJoinColumns(
      this.ctx.buildPropertyToColumnMap(metadata),
      entity,
      this.resolver,
    );
  }

  private columnNameForProperty(
    metadata: EntityScannerMetadata,
    property: string,
  ): string {
    const column = metadata.columns.find(
      (col: ColumnMetadata) => this.ctx.propKey(col) === property,
    );
    return column?.name ?? property;
  }

  /**
   * Turns the builder's conflict action into rendered SQL assignments.
   *
   * Expression entries arrive already rendered — the builder held the alias
   * resolver and the dialect. Literal entries are bound here so the column's
   * write transformer applies, which is the reason they were left alone.
   */
  private renderConflictAction<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    action: ConflictAction,
    guard: UpsertConflictGuard | null,
  ): InsertConflictAction {
    if (action.kind !== "update") return action;

    const columnNames = action.set.map((entry) =>
      this.columnNameForProperty(metadata, entry.property),
    );
    // The conflict branch is an UPDATE: writing the tenant discriminator there
    // would hand the row to another tenant, which every other write path now
    // rejects.
    this.ctx.assertTenantColumnNotInSetColumns(entity, columnNames);

    const set = action.set.map((entry, i) => {
      const columnName = columnNames[i];
      const wrapped = raw(this.ctx.wrap(columnName));
      const assigned =
        entry.kind === "expression"
          ? entry.value
          : bindParam(this.transformedValue(metadata, columnName, entry.value));
      // MySQL takes no DO UPDATE predicate, so the guard folds into every
      // assignment; PostgreSQL and SQLite get it once as a WHERE below.
      if (guard && this.ctx.isMySqlFamily()) {
        return sql`${wrapped} = IF(${guard.predicate}, ${assigned}, ${raw(`${guard.tableRef}.${this.ctx.wrap(columnName)}`)})`;
      }
      return sql`${wrapped} = ${assigned}`;
    });

    if (set.length === 0) {
      throw new InvalidQueryError(
        `createInsertBuilder(${entity.name}).doUpdate() resolved to no assignments.`,
      );
    }

    let where = action.where;
    if (guard && !this.ctx.isMySqlFamily()) {
      // The caller's predicate is parenthesized: AND binds tighter than OR, so
      // a top-level OR would otherwise leave the guard applying to one arm.
      where = where
        ? sql`(${where}) AND ${guard.predicate}`
        : guard.predicate;
    }
    return { kind: "update", set, where };
  }

  /**
   * A literal conflict-assignment value with its column's write transformer
   * applied; a key with no column metadata (an FK join column) must be a
   * scalar.
   */
  private transformedValue(
    metadata: EntityScannerMetadata,
    columnName: string,
    value: unknown,
  ): unknown {
    const site = "createInsertBuilder()";
    const column = metadata.columns.find(
      (col: ColumnMetadata) => col.name === columnName,
    );
    if (column) return this.ctx.applyWriteTransform(column, value, site);
    assertScalarBindValue(
      metadata.target?.name ?? metadata.name,
      columnName,
      value,
      () => this.ctx.getDialect(),
      site,
    );
    return value;
  }

  /**
   * @internal Backs `InsertQueryBuilder.build()` — the statement without
   * tenant scoping, which is applied only on the execute path. A
   * SINGLE_TABLE child's subtype guard is part of the statement either way.
   */
  buildBuilderInsertSql<T>(
    entity: ClazzType<T>,
    spec: InsertBuilderSpec<T>,
  ): Sql {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }
    const { combined } = this.buildUpsertGuards(entity, metadata, false);
    return this.builderInsertStatement(entity, metadata, spec, combined);
  }

  /**
   * @internal Backs `InsertQueryBuilder.execute()`.
   *
   * Statement-level, like `executeBuilderUpdate`: no `beforeInsert` /
   * `afterInsert` events and no entity hooks. The tenant column, timestamp
   * and version defaults and column transformers are applied exactly as
   * `insertMany()` applies them.
   */
  async executeBuilderInsert<T>(
    entity: ClazzType<T>,
    spec: InsertBuilderSpec<T>,
  ): Promise<{ affected: number }> {
    if (spec.items.length === 0 && !spec.source) {
      return { affected: 0 };
    }

    const metadata = this.builderInsertMetadata(entity, spec);
    const { combined } = this.buildUpsertGuards(entity, metadata);

    return this.ctx.executeInTransaction(async (session) => {
      const statement = this.builderInsertStatement(entity, metadata, spec, combined);
      const queryResult = await this.runTracked(entity, session, statement);
      await this.refuseDowngradedBuilderErrors(spec, session, queryResult);
      return { affected: this.affectedCount(queryResult, spec.items.length) };
    });
  }

  /**
   * @internal Backs `InsertQueryBuilder.executeAndReturn()`: the rows the
   * statement wrote — inserted, or updated by the conflict action — in the
   * shape a read of `entity` gives them. Relations are not loaded.
   *
   * PostgreSQL and SQLite append `RETURNING *`, which reports exactly the
   * rows written: a row skipped by `doNothing()`, `doUpdateWhere()` or the
   * tenant / subtype guard is absent. MariaDB 10.5+ does the same for a
   * plain INSERT. MySQL has no RETURNING, and what MariaDB's reports for an
   * `ON DUPLICATE KEY UPDATE` or `INSERT IGNORE` row is not specified, so
   * the MySQL family writes a single row and reads it back by key — see
   * {@link planBuilderReadBack}.
   */
  async executeBuilderInsertAndReturn<T>(
    entity: ClazzType<T>,
    spec: InsertBuilderSpec<T>,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    if (spec.items.length === 0 && !spec.source) {
      return [];
    }
    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    const mysqlFamily = this.ctx.isMySqlFamily();
    const useReturning =
      this.supportsInsertReturning() &&
      (!mysqlFamily || spec.action.kind === "none");
    if (!useReturning && !mysqlFamily) {
      const dialect = this.ctx.getDbType() ?? "this database";
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_DATABASE,
        `executeAndReturn() requires INSERT ... RETURNING, unsupported by ${dialect}. ` +
          `Use execute() and read the rows back.`,
      );
    }
    if (!useReturning && spec.source) {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `executeAndReturn() cannot return the rows of an INSERT … SELECT on MySQL. ` +
          `Without RETURNING the written rows are read back by key, and the rows a query writes have no key the ORM knows. ` +
          `Use execute(), then read the rows with the same query.`,
      );
    }
    if (!useReturning && spec.items.length > 1) {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `executeAndReturn() on MySQL writes one row per call, and got ${spec.items.length}. ` +
          `MySQL cannot return the rows of a multi-row INSERT or upsert, so each is read back by its key. ` +
          `Call it once per row, or use execute() and read the rows back.`,
      );
    }

    const metadata = this.builderInsertMetadata(entity, spec);
    const readBack = useReturning
      ? null
      : this.planBuilderReadBack(entity, metadata, spec);
    const { combined } = this.buildUpsertGuards(entity, metadata);

    return this.ctx.executeInTransaction(async (session) => {
      if (!readBack) {
        const statement = this.builderInsertStatement(entity, metadata, spec, combined);
        const queryResult = await this.runTracked(
          entity,
          session,
          sql`${statement} RETURNING *`,
        );
        return this.hydrateWrittenRows(entity, resultRows(queryResult));
      }

      const statement = this.builderInsertStatement(
        entity,
        metadata,
        readBack.spec,
        combined,
      );
      // After the statement is built: the defaults it applies (generated
      // UUID keys) are part of the key.
      const key = this.builderReadBackKey(entity, metadata, readBack, spec.items[0]);
      const queryResult = await this.runTracked(entity, session, statement);
      await this.refuseDowngradedBuilderErrors(spec, session, queryResult);

      if (spec.action.kind === "nothing" && this.affectedCount(queryResult) === 0) {
        return [];
      }
      let keyWhere: Sql[];
      if (readBack.autoPk) {
        // 0 when the conflict action left the row alone because the tenant /
        // subtype guard failed: LAST_INSERT_ID() was never evaluated.
        const insertId = okPacket(queryResult)?.insertId;
        if (insertId === undefined || insertId === null || String(insertId) === "0") {
          return [];
        }
        keyWhere = [Conditions.equals(this.ctx.wrap(readBack.autoPk.name), insertId)];
      } else {
        keyWhere = key;
      }

      const where = [
        ...keyWhere,
        this.stiDiscriminatorClause(entity),
        this.ctx.buildTenantWhereClause(entity),
      ].filter((clause): clause is Sql => clause !== null);
      const rows = resultRows(
        await this.runTracked(
          entity,
          session,
          sql`SELECT * FROM ${raw(this.ctx.wrapTable(metadata.name))} WHERE ${join(where, " AND ")}`,
        ),
      );
      if (rows.length > 1) {
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `executeAndReturn() on ${entity.name} read back ${rows.length} rows by (${readBack.keyProperties.join(", ")}). ` +
            `On MySQL the written row is read back by the onConflict() columns, so they must form a unique key.`,
        );
      }
      return this.hydrateWrittenRows(entity, rows);
    });
  }

  /**
   * The metadata a builder INSERT writes against, with the tenant column
   * stamped on its rows.
   */
  private builderInsertMetadata<T>(
    entity: ClazzType<T>,
    spec: InsertBuilderSpec<T>,
  ): EntityScannerMetadata {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }
    if (this.ctx.getTenantColumnConfig()) {
      for (const item of spec.items as Partial<T>[]) {
        this.ctx.applyTenantColumnOnInsert(entity, item);
      }
    }
    return metadata;
  }

  /** The builder's INSERT, with the tenant / subtype guard folded in. */
  private builderInsertStatement<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    spec: InsertBuilderSpec<T>,
    guard: UpsertConflictGuard | null,
  ): Sql {
    const prepared = this.prepareBuilderInsert(entity, metadata, spec, guard);
    return this.dmlSqlBuilder.buildInsertOnConflictSql({
      tableName: this.ctx.wrapTable(metadata.name),
      columns: prepared.columns,
      rows: prepared.rows,
      conflictColumns: prepared.conflictColumns,
      constraintName: spec.target?.constraintName,
      indexPredicate: spec.target?.indexPredicate,
      action: prepared.action,
    });
  }

  /**
   * How a MySQL-family `executeAndReturn()` finds the one row it wrote.
   *
   * - An auto-increment key comes back as the insert id. The update path
   *   reports none, so the conflict action also assigns
   *   `pk = LAST_INSERT_ID(pk)`, which leaves the key as it is and reports
   *   it as the insert id.
   * - Any other key is taken from the row itself: the `onConflict()` columns
   *   when an update arbitrates on them, else the primary key. MySQL checks
   *   every unique key, so a conflict on a key the caller did not name is
   *   read back by the named one.
   */
  private planBuilderReadBack<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    spec: InsertBuilderSpec<T>,
  ): BuilderReadBack<T> {
    const pkColumns = metadata.columns.filter(
      (col: ColumnMetadata) => col.options?.primary,
    );
    if (pkColumns.length === 0) {
      throw new PrimaryKeyNotFoundError(entity.name);
    }

    const autoPk =
      pkColumns.length === 1 && pkColumns[0].options?.autoIncrement
        ? pkColumns[0]
        : null;
    if (autoPk) {
      if (spec.action.kind !== "update") {
        return { spec, autoPk, keyProperties: [this.ctx.propKey(autoPk)] };
      }
      const pkProperty = this.ctx.propKey(autoPk);
      if (spec.action.set.some((entry) => entry.property === pkProperty)) {
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_OPERATION,
          `executeAndReturn() on MySQL cannot read back a row whose doUpdate() assigns the auto-increment key '${pkProperty}'. ` +
            `Leave the key out of doUpdate(), or use execute().`,
        );
      }
      const storedKey = raw(
        `${this.ctx.wrap(metadata.name)}.${this.ctx.wrap(autoPk.name)}`,
      );
      return {
        spec: {
          ...spec,
          action: {
            ...spec.action,
            set: [
              ...spec.action.set,
              {
                kind: "expression",
                property: pkProperty,
                value: sql`LAST_INSERT_ID(${storedKey})`,
              },
            ],
          },
        },
        autoPk,
        keyProperties: [pkProperty],
      };
    }

    const conflictProperties = spec.target?.properties ?? [];
    const keyProperties =
      spec.action.kind === "update" && conflictProperties.length > 0
        ? conflictProperties
        : pkColumns.map((col: ColumnMetadata) => this.ctx.propKey(col));
    return { spec, autoPk: null, keyProperties };
  }

  /**
   * The `col = value` conditions that find a MySQL-family builder row again
   * by a key it states. Empty for an auto-increment key, which comes back
   * as the insert id instead.
   */
  private builderReadBackKey<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    readBack: BuilderReadBack<T>,
    row: InsertValues<T>,
  ): Sql[] {
    if (readBack.autoPk) return [];
    const values = fieldsOf(row);
    return readBack.keyProperties.map((property) => {
      const columnName = this.columnNameForProperty(metadata, property);
      const related = this.relatedKey(this.keyHolders(entity, columnName), property, values);
      if (related !== undefined && !isSqlFragment(related)) {
        return Conditions.equals(this.ctx.wrap(columnName), related);
      }
      const value = values[property];
      if (value === undefined || value === null || isSqlFragment(value)) {
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_OPERATION,
          `executeAndReturn() on MySQL reads the written ${entity.name} row back by (${readBack.keyProperties.join(", ")}), ` +
            `so the row must state '${property}' as a value.`,
        );
      }
      return Conditions.equals(
        this.ctx.wrap(columnName),
        this.transformedValue(metadata, columnName, value),
      );
    });
  }

  /**
   * Whether a bulk write takes column `part` of `rel`'s key from the relation
   * rather than from `property`, which declares the column. A related row
   * wins, as in save(): a row that was read holds the old key under the
   * property and the new one in the relation. Two relations do not:
   *
   * - `null`, which a read leaves beside the key when the related row is
   *   soft-deleted or otherwise out of sight.
   * - One whose key is converted on reads only, so that the related row does
   *   not hold it as it is stored.
   */
  private takesRelatedKey(rel: ForeignKeyRelation, part: number, itemFields: EntityFields, property: string): boolean {
    if (itemFields[property] === undefined) return true;
    const related = statedRelation(itemFields, rel.propertyKey);
    if (related === undefined || related === null) return false;
    if (typeof related !== "object") return true;
    const Related = rel.getRelatedEntity();
    const referenced = isCompositeJoin(rel)
      ? this.resolver.resolveJoinColumnPairs(rel, Related)?.[part]?.referenced
      : this.resolver.resolveReferencedColumn(rel.references, Related);
    return !referenced || !convertsOnReadOnly(referenced);
  }

  /** The relations of `entity` whose key holds `columnName`, each with the column's position in it. */
  private keyHolders<T>(entity: ClazzType<T>, columnName: string): Array<{ rel: ForeignKeyRelation; part: number }> {
    return this.resolver.resolveForeignKeyRelations(entity).flatMap((rel) =>
      fkParts(rel).flatMap(({ joinColumn, part }) => (joinColumn === columnName ? [{ rel, part }] : [])),
    );
  }

  /**
   * The key a bulk write takes for a column from one of `holders` rather than
   * from `property`, which declares it (see {@link WriteExecutor.takesRelatedKey}).
   */
  private relatedKey(
    holders: ReadonlyArray<{ rel: ForeignKeyRelation; part: number }>,
    property: string,
    itemFields: EntityFields,
  ): RawValue | undefined {
    for (const { rel, part } of holders) {
      if (!this.takesRelatedKey(rel, part, itemFields, property)) continue;
      const key = this.resolveFkValue(rel, itemFields, part);
      if (key !== undefined && key !== null) return key as RawValue;
    }
    return undefined;
  }

  /** Raw rows of `entity`'s table, hydrated the way a read hydrates them. */
  private hydrateWrittenRows<T>(
    entity: ClazzType<T>,
    rows: DriverRow[],
  ): InstanceType<ClazzType<T>>[] {
    return ResultTransformerFactory.create().toEntities(entity, {
      results: this.returnedRows(entity, rows),
      fields: [],
    }) as InstanceType<ClazzType<T>>[];
  }

  /** Runs one statement on the session, tracked like every other write. */
  private async runTracked<T>(
    entity: ClazzType<T>,
    session: TransactionSessionManager,
    statement: Sql,
  ): Promise<DriverExecResult> {
    const start = Date.now();
    this.ctx.beginTrackQuery();
    const queryResult = (await session.query(statement)) as DriverExecResult;
    this.ctx.trackQuery(
      entity.name,
      statement.text ?? String(statement),
      Date.now() - start,
    );
    return queryResult;
  }

  /**
   * A builder `doNothing()` is `INSERT IGNORE` on the MySQL family, which
   * downgrades more than the duplicate key — see
   * {@link refuseDowngradedInsertErrors}.
   */
  private async refuseDowngradedBuilderErrors<T>(
    spec: InsertBuilderSpec<T>,
    session: TransactionSessionManager,
    queryResult: DriverExecResult,
  ): Promise<void> {
    if (spec.action.kind !== "nothing" || !this.ctx.isMySqlFamily()) return;
    await refuseDowngradedInsertErrors(session, queryResult, "InsertQueryBuilder.doNothing()");
  }

  async insertMany<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): Promise<{ affected: number }> {
    const runs = this.singleTableRuns(entity, items, "insertMany");
    const counts = await this.writeRuns(runs, (run, session) =>
      this.insertRun(run.rowClass, run.rows, session),
    );
    return { affected: totalOf(counts) };
  }

  /** {@link insertMany} for rows that are all written as `entity`. */
  private async insertRun<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    existingSession?: TransactionSessionManager,
  ): Promise<number> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    this.ctx.validateWriteInputKeys(entity, metadata, items, "insertMany");

    return this.ctx.executeInTransaction((session) =>
      restoreOnRollback(session, items, async () => {
        this.applyBulkInsertDefaults(entity, metadata, items);

        const insertableColumns = this.selectBulkInsertColumns(
          entity,
          metadata,
          items,
        );
        const { columns, valueRows } = this.buildBulkInsertRows(
          entity,
          insertableColumns,
          items,
          "insertMany()",
        );

        const queryStr = sql`INSERT INTO ${raw(this.ctx.wrapTable(metadata.name))} (${join(columns, ", ")}) VALUES ${join(valueRows, ", ")}`;

        const queryResult = (await session.query(queryStr)) as DriverExecResult;

        return this.affectedCount(queryResult, items.length);
      }),
      existingSession,
    );
  }

  async insertManyAndReturn<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
  ): Promise<InstanceType<ClazzType<T>>[]> {
    const runs = this.singleTableRuns(entity, items, "insertManyAndReturn");
    const inserted = await this.writeRuns(runs, (run, session) =>
      this.insertRunAndReturn(run.rowClass, run.rows, session),
    );
    return inserted.flat();
  }

  /** {@link insertManyAndReturn} for rows that are all written as `entity`. */
  private async insertRunAndReturn<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    existingSession?: TransactionSessionManager,
  ): Promise<InstanceType<ClazzType<T>>[]> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    // Fail fast (before building any SQL) when the dialect cannot return rows
    // from an INSERT, so MySQL produces a clear, predictable error.
    if (!this.supportsInsertReturning()) {
      const dialect = this.ctx.getDbType() ?? "this database";
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_DATABASE,
        `insertManyAndReturn() requires INSERT ... RETURNING, unsupported by ${dialect}. ` +
          `Use saveMany() to insert and return entities one row at a time.`,
      );
    }

    this.ctx.validateWriteInputKeys(entity, metadata, items, "insertManyAndReturn");

    return this.ctx.executeInTransaction((session) =>
      restoreOnRollback(session, items, async () => {
        this.applyBulkInsertDefaults(entity, metadata, items);

        const insertableColumns = this.selectBulkInsertColumns(
          entity,
          metadata,
          items,
        );
        const { columns, valueRows } = this.buildBulkInsertRows(
          entity,
          insertableColumns,
          items,
          "insertManyAndReturn()",
        );

        // Same multi-row INSERT as insertMany(), with RETURNING * appended so the
        // generated PKs and DB defaults come back without a re-read. RETURNING *
        // is the portable form across PostgreSQL and SQLite; no driver exposes a
        // column-list returning helper, so it is emitted directly here.
        const queryStr = sql`INSERT INTO ${raw(this.ctx.wrapTable(metadata.name))} (${join(columns, ", ")}) VALUES ${join(valueRows, ", ")} RETURNING *`;

        const queryResult = (await session.query(queryStr)) as DriverExecResult;

        // PostgreSQL / SQLite (better-sqlite3 .all() on a RETURNING statement)
        // both surface the rows under `results`, in insertion (input) order.
        // #369: route them through ResultTransformer so DB column names map back
        // to property keys (explicit @Column({ name }) + NamingStrategy) and
        // column transformers apply on read — the same path find() uses.
        return ResultTransformerFactory.create().toEntities(entity, {
          results: this.returnedRows(entity, resultRows(queryResult)),
          fields: [],
        }) as InstanceType<ClazzType<T>>[];
      }),
      existingSession,
    );
  }

  /** beforeDelete hooks, events and subscribers for a criteria-based delete. */
  private async emitBeforeDelete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<void> {
    await this.cascadeHandler.runHooks(entity, criteria, "beforeDelete");
    await this.eventEmitter.emit("beforeDelete", { entity, data: criteria });
    await this.ctx.notifySubscribers(entity, "beforeDelete", {
      entityClass: entity,
      criteria,
      manager: this.ctx.getManager(),
    } as DeleteEvent<T>);
  }

  /**
   * afterDelete hooks, events and subscribers for a criteria-based delete.
   * A delete that matched no row deleted nothing, so nothing fires — the
   * same rule save() follows for an UPDATE that matched no row.
   */
  private async emitAfterDelete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    affected: number,
  ): Promise<void> {
    if (affected === 0) return;
    await this.cascadeHandler.runHooks(entity, criteria, "afterDelete");
    await this.eventEmitter.emit("afterDelete", { entity, data: criteria, affected });
    await this.ctx.notifySubscribers(entity, "afterDelete", {
      entityClass: entity,
      criteria,
      manager: this.ctx.getManager(),
      affected,
    } as DeleteEvent<T>);
  }

  /**
   * The WHERE a delete runs with: the user's criteria, narrowed to the STI
   * subtype and to the active tenant.
   *
   * The empty-criteria guard MUST run before the tenant predicate is
   * appended — otherwise tenant scoping alone would satisfy the check and
   * permit a "delete all my rows" call. DeleteWithoutConditionsError catches
   * that class of bug and must stay gated on user-supplied criteria only.
   */
  private buildDeleteWhereSql<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    criteria: WhereClause<T>,
    strategy: InheritanceStrategy | null,
  ): Sql {
    const deletePropToCol = this.ctx.buildPropertyToColumnMap(metadata);
    const whereMap: Sql[] = this.resolveCriteriaWhere(criteria, deletePropToCol);

    // Same rule as the tenant predicate: the STI discriminator is appended
    // by the ORM, not the caller, so it must not satisfy the guard either —
    // a criteria that resolves to nothing (`{ OR: [] }`) would otherwise
    // delete every row of the subtype.
    if (whereMap.length === 0) {
      throw new DeleteWithoutConditionsError("Delete");
    }

    const deleteSti = this.stiDiscriminatorClause(entity, strategy);
    if (deleteSti) {
      whereMap.push(deleteSti);
    }

    const tenantDeleteWhere = this.ctx.buildTenantWhereClause(entity);
    if (tenantDeleteWhere) {
      whereMap.push(tenantDeleteWhere);
    }

    return join(whereMap, " AND ");
  }

  /**
   * Whether a delete on `entity` spans the tables of a JOINED (table-per-type)
   * hierarchy: a child, whose row is split between the root table and its
   * own, or a root with subclasses, whose rows may each own a child row.
   */
  private isJoinedHierarchyDelete<T>(
    entity: ClazzType<T>,
    strategy: InheritanceStrategy | null,
  ): boolean {
    if (strategy !== "JOINED") return false;
    return (
      this.inheritanceResolver.isChildEntity(entity) ||
      this.inheritanceResolver.getConcreteEntities(entity).length > 1
    );
  }

  /**
   * The tables and aliases a write on a JOINED hierarchy member runs with,
   * or null when the root has no metadata or the entity no primary key —
   * the caller then falls through to the single-table statement.
   */
  private joinedWriteScope<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
  ): JoinedWriteScope | null {
    const root = this.inheritanceResolver.getRoot(entity);
    const rootMeta = root ? this.resolver.resolveEntityMetadata(root) : undefined;
    const key = rootMeta?.columns.filter(
      (column: ColumnMetadata) => column.options?.primary,
    );
    if (!root || !rootMeta || !key?.length) {
      return null;
    }

    const isChild = root !== entity;
    const rootAlias = this.ctx.wrap("tpt_root");
    const childAlias = this.ctx.wrap("tpt_child");
    const onKey = joinedKeyCondition((n) => this.ctx.wrap(n), rootMeta, childAlias, rootAlias)!;
    const rootColumns = joinedRootColumns(this.resolver, root);
    const childTables = isChild
      ? [metadata.name]
      : this.inheritanceResolver
          .getConcreteEntities(entity)
          .filter((concrete) => concrete !== entity)
          .map((concrete) => this.resolver.resolveEntityMetadata(concrete)?.name)
          .filter((name): name is string => !!name);

    return {
      rootMeta,
      key,
      childTables,
      rootColumns,
      qualify: (column) =>
        `${isChild && !rootColumns.has(column) ? childAlias : rootAlias}.${this.ctx.wrap(column)}`,
      from: isChild
        ? sql`${raw(this.ctx.wrapTable(metadata.name))} AS ${raw(childAlias)} INNER JOIN ${raw(this.ctx.wrapTable(rootMeta.name))} AS ${raw(rootAlias)} ON ${raw(onKey)}`
        : sql`${raw(this.ctx.wrapTable(rootMeta.name))} AS ${raw(rootAlias)}`,
    };
  }

  /** Criteria resolved against a JOINED scope, each column on its own table. */
  private resolveJoinedCriteria<T>(
    scope: JoinedWriteScope,
    criteria: WhereClause<T>,
    propertyToColumn: Map<string, string>,
  ): Sql[] {
    return resolveWhereClause(criteria, {
      wrapColumn: (n) => this.ctx.wrap(n),
      dialect: this.ctx.getDialect(),
      dialectExpression: createDialectExpression(this.ctx.getDialect()),
      propertyToColumn,
      qualified: true,
      qualifyColumn: scope.qualify,
    });
  }

  /**
   * The tenant predicate of a criteria write: on the statement's own table,
   * or — for a JOINED scope — on the root alias, which holds the column.
   */
  private writeTenantWhere<T>(
    entity: ClazzType<T>,
    scope: JoinedWriteScope | null,
  ): Sql | null {
    return scope
      ? this.ctx.buildTenantWhereClause(entity, "tpt_root", "root")
      : this.ctx.buildTenantWhereClause(entity);
  }

  /** `column`, qualified for a JOINED scope's key read or bare otherwise. */
  private writeColumnRef(scope: JoinedWriteScope | null, column: string): string {
    return scope ? scope.qualify(column) : this.ctx.wrap(column);
  }

  /**
   * The primary keys of the rows a JOINED write matches. The rows are locked
   * (`FOR UPDATE`, PostgreSQL / MySQL) so the statements that follow by key
   * write exactly the rows the predicates matched; SQLite writes are
   * serialized by the database itself.
   */
  private async selectJoinedKeys(
    scope: JoinedWriteScope,
    predicates: Sql[],
    session: TransactionSessionManager,
    orderBySql?: Sql,
    limit?: number,
  ): Promise<unknown[][]> {
    const aliases = scope.key.map((_, i) => (i === 0 ? "pk" : `pk_${i}`));
    const selected = scope.key.map(
      (col, i) => `${this.ctx.wrap("tpt_root")}.${this.ctx.wrap(col.name)} AS ${this.ctx.wrap(aliases[i])}`,
    );
    let query = sql`SELECT ${raw(selected.join(", "))} FROM ${scope.from}`;
    if (predicates.length > 0) query = sql`${query} WHERE ${join(predicates, " AND ")}`;
    if (orderBySql) query = sql`${query} ${orderBySql}`;
    if (limit !== undefined) query = sql`${query} LIMIT ${raw(String(limit))}`;
    if (!this.ctx.isSqlite()) query = sql`${query} FOR UPDATE`;
    const matched = await session.query(query);
    return resultRows(matched).map((row) => aliases.map((alias) => row[alias]));
  }

  /** Runs `write` over the rows of `ids`, binding {@link TPT_KEY_CHUNK} values at a time. */
  private async forEachKeyChunk(
    scope: JoinedWriteScope,
    ids: unknown[][],
    write: (byKey: Sql) => Promise<void>,
  ): Promise<void> {
    const columns = scope.key.map((col) => this.ctx.wrap(col.name));
    const size = Math.floor(TPT_KEY_CHUNK / columns.length);
    for (let i = 0; i < ids.length; i += size) {
      await write(keyIn(columns, ids.slice(i, i + size)));
    }
  }

  /**
   * TPT delete. The criteria may name columns of either table and the child
   * rows must go before the root rows they reference, so no single WHERE
   * serves every statement: the matching primary keys are read first — a
   * child through its INNER JOIN with the root, each column qualified with
   * the table that holds it, a root from its own table — and every table
   * is then deleted by those keys, child tables first. Called on the root,
   * that is every subclass table; on a child, its own table. The root
   * DELETE reports the affected count.
   *
   * Returns null when the root has no metadata, so the caller falls through
   * to the single-table delete.
   */
  private async deleteJoinedRows<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    criteria: WhereClause<T>,
    session: TransactionSessionManager,
  ): Promise<number | null> {
    const scope = this.joinedWriteScope(entity, metadata);
    if (!scope) {
      return null;
    }

    const whereMap = this.resolveJoinedCriteria(
      scope,
      criteria,
      this.ctx.buildPropertyToColumnMap(metadata),
    );
    if (whereMap.length === 0) {
      throw new DeleteWithoutConditionsError("Delete");
    }
    const tenantWhere = this.writeTenantWhere(entity, scope);
    if (tenantWhere) {
      whereMap.push(tenantWhere);
    }

    return this.deleteJoinedKeys(entity, scope, whereMap, session);
  }

  /**
   * Deletes the rows of a JOINED hierarchy member that `predicates` match
   * (every row when there are none) from each table that holds part of
   * them: the matching keys are read first, then every child table and the
   * root are deleted by those keys, child tables first. Returns the root
   * DELETE's affected count.
   */
  private async deleteJoinedKeys<T>(
    entity: ClazzType<T>,
    scope: JoinedWriteScope,
    predicates: Sql[],
    session: TransactionSessionManager,
  ): Promise<number> {
    const ids = await this.selectJoinedKeys(scope, predicates, session);
    let affected = 0;
    await this.forEachKeyChunk(scope, ids, async (byKey) => {
      const byPk = (tableName: string) =>
        sql`DELETE FROM ${raw(this.ctx.wrapTable(tableName))} WHERE ${byKey}`;
      await this.executePerTable(entity, scope.childTables, byPk, session);
      affected += await this.executePerTable(
        entity,
        [scope.rootMeta.name],
        byPk,
        session,
      );
    });
    return affected;
  }

  /**
   * TPT criteria update — updateMany(), update(), increment(), softDelete()
   * and restore() on a JOINED child. The predicates and the SET list may
   * each name columns of either table, so, as for a delete, the matching
   * keys are read first (in `orderBySql` order, up to `limit`) and each
   * table then takes the assignments to its own columns by those keys. The
   * root statement reports the affected count when it runs, else the
   * child's.
   */
  private async updateJoinedRows<T>(
    entity: ClazzType<T>,
    scope: JoinedWriteScope,
    setEntries: SetEntry[],
    predicates: Sql[],
    session: TransactionSessionManager,
    orderBySql?: Sql,
    limit?: number,
  ): Promise<number> {
    const ids = await this.selectJoinedKeys(
      scope,
      predicates,
      session,
      orderBySql,
      limit,
    );
    const rootSet = setEntries.filter((entry) => scope.rootColumns.has(entry.column));
    const childSet = setEntries.filter((entry) => !scope.rootColumns.has(entry.column));

    let rootAffected = 0;
    let childAffected = 0;
    await this.forEachKeyChunk(scope, ids, async (byKey) => {
      const byPk = (assignments: SetEntry[]) => (tableName: string) =>
        sql`UPDATE ${raw(this.ctx.wrapTable(tableName))} SET ${join(
          assignments.map((entry) => entry.clause),
          ", ",
        )} WHERE ${byKey}`;
      if (rootSet.length > 0) {
        rootAffected += await this.executePerTable(
          entity,
          [scope.rootMeta.name],
          byPk(rootSet),
          session,
        );
      }
      if (childSet.length > 0) {
        childAffected += await this.executePerTable(
          entity,
          scope.childTables,
          byPk(childSet),
          session,
        );
      }
    });
    return rootSet.length > 0 ? rootAffected : childAffected;
  }

  /**
   * The DELETE of a non-JOINED entity, under query tracking: one statement
   * for each of `tables`.
   */
  private async executeDelete<T>(
    entity: ClazzType<T>,
    tables: string[],
    whereSql: Sql,
    session: TransactionSessionManager,
  ): Promise<number> {
    return this.executePerTable(
      entity,
      tables,
      (tableName) =>
        sql`DELETE FROM ${raw(this.ctx.wrapTable(tableName))} WHERE ${whereSql}`,
      session,
    );
  }

  async delete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult> {
    const metadata = this.resolver.resolveEntityMetadata(entity);

    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    this.ctx.validateCriteriaKeys(metadata, criteria, entity.name);
    this.assertCriteriaHasPredicate(metadata, criteria, "Delete");
    const strategy = this.inheritanceResolver.getStrategy(entity);
    // A row of a SINGLE_TABLE or JOINED hierarchy is in the tables its root names.
    const ownTable = takesOwnTable(entity) && strategy === "TABLE_PER_CLASS";
    const tables = ownTable ? [metadata.name] : this.resolveWriteTables(entity, metadata);

    return this.ctx.executeInTransaction(async (session) => {
      await this.emitBeforeDelete(entity, criteria);

      // cascade remove — the handler issues the child deletes (and the
      // parent-PK SELECT) through the public ctx.delete/ctx.find, which only
      // join an ambient ALS session. Publish this transaction's session so
      // they reuse it instead of opening a second one: a nested BEGIN crashes
      // SQLite's single shared connection, and on pooled drivers the children
      // would commit independently of the parent delete (#414).
      const afterParentDelete = await runInSession(session, () =>
        this.cascadeHandler.cascadeDeleteOneToMany(entity, criteria, ownTable),
      );

      const joinedAffected = this.isJoinedHierarchyDelete(entity, strategy)
        ? await this.deleteJoinedRows(entity, metadata, criteria, session)
        : null;

      const affected =
        joinedAffected ??
        (await this.executeDelete(
          entity,
          tables,
          this.buildDeleteWhereSql(entity, metadata, criteria, strategy),
          session,
        ));

      // Owning-side OneToOne targets the deleted rows referenced.
      if (afterParentDelete) {
        await runInSession(session, afterParentDelete);
      }

      await this.emitAfterDelete(entity, criteria, affected);

      return { affected };
    });
  }
  async deleteMany<T>(entity: ClazzType<T>, ids: unknown[]): Promise<DeleteResult> {
    if (ids.length === 0) {
      return { affected: 0 };
    }

    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    const pkColumns = metadata.columns.filter(
      (column: ColumnMetadata) => column.options?.primary,
    );
    if (pkColumns.length === 0) {
      throw new PrimaryKeyNotFoundError(entity.name);
    }

    // The criteria this bulk delete stands for, as delete() would spell it
    // — what the events report and the cascade resolves parents from — and
    // the key predicate of the statement.
    const { criteria, keyWhere } =
      pkColumns.length === 1
        ? this.scalarDeleteKeys<T>(pkColumns[0], ids)
        : this.compositeDeleteKeys<T>(entity, metadata, pkColumns, ids);

    return this.ctx.executeInTransaction(async (session) => {
      await this.emitBeforeDelete(entity, criteria);

      // cascade remove — same as delete(): the children go first, on this
      // transaction's session (#414). Without it a bulk delete either failed
      // on the FK or, with constraints off, orphaned every child.
      const afterParentDelete = await runInSession(session, () =>
        this.cascadeHandler.cascadeDeleteOneToMany(entity, criteria),
      );

      // A TPT row spans the root table and a child table: deleting one
      // table's rows would orphan the other's, or trip the child→root FK.
      const strategy = this.inheritanceResolver.getStrategy(entity);
      const joinedAffected = this.isJoinedHierarchyDelete(entity, strategy)
        ? await this.deleteJoinedRows(entity, metadata, criteria, session)
        : null;
      if (joinedAffected !== null) {
        if (afterParentDelete) await runInSession(session, afterParentDelete);
        await this.emitAfterDelete(entity, criteria, joinedAffected);
        return { affected: joinedAffected };
      }

      // Tenant scoping — PKs may collide across tenants (e.g. autoIncrement
      // resets per schema), so `deleteMany([1, 2])` under tenant A must not
      // affect tenant B's rows with the same IDs. A SINGLE_TABLE child is
      // scoped the same way: its siblings' keys live in the same table.
      const where = [
        ...keyWhere,
        this.ctx.buildTenantWhereClause(entity),
        this.stiDiscriminatorClause(entity, strategy),
      ].filter((clause): clause is Sql => clause !== null);
      const affected = await this.executePerTable(
        entity,
        this.resolveWriteTables(entity, metadata),
        (tableName) =>
          sql`DELETE FROM ${raw(this.ctx.wrapTable(tableName))} WHERE ${join(where, " AND ")}`,
        session,
      );

      if (afterParentDelete) await runInSession(session, afterParentDelete);
      await this.emitAfterDelete(entity, criteria, affected);

      return { affected };
    });
  }

  /**
   * The keys of a deleteMany on a single-column primary key: scalar values,
   * deleted with one `IN` list.
   */
  private scalarDeleteKeys<T>(
    pk: ColumnMetadata,
    ids: unknown[],
  ): { criteria: WhereClause<T>; keyWhere: Sql[] } {
    for (const id of ids) {
      if (typeof id !== "string" && typeof id !== "number" && typeof id !== "bigint") {
        throw new InvalidQueryError(
          `deleteMany() expects scalar primary key values (string | number | bigint), but received ${typeof id}`,
          "Pass only primitive ID values, e.g. deleteMany(User, [1, 2, 3])",
        );
      }
    }
    const placeholders = join(
      ids.map((id) => sql`${id as string | number}`),
      ", ",
    );
    return {
      criteria: { [this.ctx.propKey(pk)]: ids } as WhereClause<T>,
      keyWhere: [sql`${raw(this.ctx.wrap(pk.name))} IN (${placeholders})`],
    };
  }

  /**
   * The keys of a deleteMany on a composite primary key: one object per row
   * naming every key column, deleted as `(a = ? AND b = ?) OR …`. A scalar
   * names only part of a key, and deleting by it would remove every row
   * sharing that part, so it is rejected.
   */
  private compositeDeleteKeys<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    pkColumns: ColumnMetadata[],
    ids: unknown[],
  ): { criteria: WhereClause<T>; keyWhere: Sql[] } {
    const propKey = (col: ColumnMetadata) => this.ctx.propKey(col);
    const keys = ids.map((id, i) => {
      assertCompositeKey(
        "deleteMany",
        entity.name,
        pkColumns,
        propKey,
        id,
        "the delete would remove rows",
        i,
      );
      return pickCompositeKey(pkColumns, propKey, id as Record<string, unknown>);
    });
    const criteria = { OR: keys } as WhereClause<T>;
    return {
      criteria,
      keyWhere: this.resolveCriteriaWhere(
        criteria,
        this.ctx.buildPropertyToColumnMap(metadata),
      ),
    };
  }

  /**
   * Deletes every row of `entity` the caller can see, with DELETE in the
   * caller's transaction — the same rows on every dialect:
   *
   * - under `tenant_column`, the current tenant's rows only (a missing
   *   context is handled by the `tenantOnMissingContext` policy, as for
   *   delete());
   * - a SINGLE_TABLE child's own subtype's rows;
   * - a JOINED child's rows in its table and the root's, and a JOINED
   *   root's in every table of the hierarchy, child tables first;
   * - a TABLE_PER_CLASS root's rows in every concrete table.
   *
   * No other table is written: a foreign key that references the deleted
   * rows applies its declared ON DELETE action, and a RESTRICT / NO ACTION
   * key with referencing rows fails the clear. Identity counters are not
   * restarted. No hooks, events or cascades run.
   */
  async clear<T>(entity: ClazzType<T>): Promise<void> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    const strategy = this.inheritanceResolver.getStrategy(entity);
    await this.ctx.executeInTransaction(async (session) => {
      const scope = this.isJoinedHierarchyDelete(entity, strategy)
        ? this.joinedWriteScope(entity, metadata)
        : null;
      if (scope) {
        const tenantWhere = this.writeTenantWhere(entity, scope);
        await this.deleteJoinedKeys(entity, scope, tenantWhere ? [tenantWhere] : [], session);
        return;
      }

      const where = [
        this.ctx.buildTenantWhereClause(entity),
        this.stiDiscriminatorClause(entity, strategy),
      ].filter((clause): clause is Sql => clause !== null);
      await this.executePerTable(
        entity,
        this.resolveWriteTables(entity, metadata),
        (tableName) => {
          const statement = sql`DELETE FROM ${raw(this.ctx.wrapTable(tableName))}`;
          return where.length > 0 ? sql`${statement} WHERE ${join(where, " AND ")}` : statement;
        },
        session,
      );
    });
  }

  async update<T>(
    entity: ClazzType<T>,
    where: WhereClause<T>,
    data: UpdateData<T>,
  ): Promise<{ affected: number }> {
    // Same body as updateMany(), but the bind guard names the method the
    // caller actually called.
    return this.runUpdateMany(entity, data, { where }, "update()");
  }

  /**
   * Rejects an updateMany the ORM refuses to run: a criteria-less update
   * (which would touch every row), a nonsensical LIMIT, and unknown keys on
   * either the SET payload or the WHERE.
   */
  private validateUpdateManyInput<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    data: UpdateData<T>,
    options: UpdateManyOptions<T>,
  ): void {
    const { where, limit } = options;
    if (!where || Object.keys(where).length === 0) {
      throw new DeleteWithoutConditionsError("Update");
    }

    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        throw new InvalidQueryError(
          `updateMany limit must be a non-negative integer, got ${String(limit)}`,
        );
      }
    }

    this.ctx.validateUpdateDataKeys(metadata, data, entity.name);
    this.ctx.validateCriteriaKeys(metadata, where, entity.name, "where");
    // Before updateMany's empty-SET early return, which used to answer
    // { affected: 0 } for a where that resolves to nothing.
    this.assertCriteriaHasPredicate(metadata, where, "Update");
    // A criteria update is scoped to the caller's own rows, but nothing stopped
    // it from handing one of them to another tenant.
    this.ctx.assertTenantColumnOnUpdate(entity, data as Partial<T>);
  }

  /**
   * One SET value of a criteria update — `updateMany()`, `update()` and
   * `createUpdateBuilder().set()` — ready to bind.
   *
   * A key that names a column gets the column's write transforms, as save()
   * applies them (`transformer.to`, registered column types, the JSON
   * round-trip), and the bind guard behind them. A key with no column
   * metadata — a `@ManyToOne` FK shadow property such as `ownerId` — is bound
   * as given once it is known to be a scalar. A raw `sql` fragment is spliced
   * as written.
   *
   * @internal Also backs `UpdateQueryBuilder.set()` through the callback
   *   `EntityManager.createUpdateBuilder()` injects.
   */
  criteriaSetValue(
    metadata: EntityScannerMetadata,
    entityName: string,
    key: string,
    dbCol: string,
    value: unknown,
    site: string,
  ): unknown {
    if (isSqlFragment(value)) return value;
    const column = metadata.columns.find(
      (col: ColumnMetadata) => col.name === dbCol,
    );
    if (column) return this.ctx.applyWriteTransform(column, value, site);
    assertScalarBindValue(
      entityName,
      key,
      value,
      () => this.ctx.getDialect(),
      site,
    );
    return value;
  }

  /**
   * The SET clauses for a criteria-based update: the caller's defined values
   * (through {@link criteriaSetValue}), plus `@UpdateTimestamp` unless the
   * payload sets it explicitly.
   *
   * The `@Version` bump is deliberately NOT here — it belongs after the
   * caller checks for an empty SET map, or an update with nothing to write
   * would still bump every matched row's version. See
   * {@link appendVersionIncrement}.
   */
  private buildUpdateManySetClauses<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    data: UpdateData<T>,
    propertyToColumn: Map<string, string>,
    tenantColumnName: string | null,
    site: string,
  ): SetEntry[] {
    const dataFields = fieldsOf(data);
    const setEntries: SetEntry[] = [];
    for (const key in data) {
      const value = dataFields[key];
      if (value !== undefined) {
        const dbCol = propertyToColumn.get(key) ?? key;
        // Same rule as save(): while a tenant predicate applies the
        // discriminator is ORM-owned, so a payload repeating the current
        // tenant is dropped rather than rewritten. Validation refused a
        // foreign value under the column's own names; a relation's key
        // property can name the column too.
        if (tenantColumnName && dbCol === tenantColumnName) {
          const rel = this.resolver
            .resolveForeignKeyRelations(entity)
            .find(({ propertyKey }) => propertyKey === key);
          this.ctx.assertSameTenant(entity, key, rel ? this.resolveFkValue(rel, dataFields) : value);
          continue;
        }
        const bound = this.criteriaSetValue(
          metadata,
          entity.name,
          key,
          dbCol,
          value,
          site,
        );
        setEntries.push({
          column: dbCol,
          clause: sql`${raw(this.ctx.wrap(dbCol))} = ${bindParam(bound)}`,
        });
      }
    }

    const updateTsColName = this.resolver.getUpdateTimestampColumn(entity);
    if (updateTsColName) {
      const hasExplicit = setEntries.some(
        (entry) => entry.clause.text?.includes(this.ctx.wrap(updateTsColName)),
      );
      if (!hasExplicit) {
        setEntries.push({
          column: updateTsColName,
          clause: sql`${raw(this.ctx.wrap(updateTsColName))} = ${bindParam(new Date())}`,
        });
      }
    }

    return setEntries;
  }

  /**
   * @Version: optimistic-lock counter. Criteria-based updates must bump it
   * exactly like save() does, or a later save() holding a now-stale version
   * would slip past the lock undetected. Skipped when the caller sets the
   * version property explicitly, which the SET list already carries.
   *
   * getVersionColumn returns the DB column name once register() has applied
   * the NamingStrategy, so it is compared with the SET columns, not with the
   * payload's property keys.
   */
  private appendVersionIncrement<T>(
    entity: ClazzType<T>,
    setEntries: SetEntry[],
  ): void {
    const column = this.resolver.getVersionColumn(entity);
    if (!column || setEntries.some((entry) => entry.column === column)) return;
    const versionCol = this.ctx.wrap(column);
    setEntries.push({
      column,
      clause: sql`${raw(versionCol)} = ${raw(versionCol)} + 1`,
    });
  }

  /**
   * The WHERE a criteria-based update runs with: the caller's criteria,
   * intersected with the tenant filter (so an updateMany can never cross
   * tenant boundaries), narrowed to the STI subtype (never siblings sharing
   * the single table), and — unless `withDeleted` — limited to rows that are
   * not soft-deleted, so a bulk update never resurrects trashed data.
   *
   * The empty-criteria guard runs on user input only, in
   * {@link validateUpdateManyInput}, before any of these are appended.
   *
   * With a JOINED `scope` every column is qualified for the key read.
   */
  private buildUpdateManyWhereClauses<T>(
    entity: ClazzType<T>,
    options: UpdateManyOptions<T>,
    propertyToColumn: Map<string, string>,
    scope: JoinedWriteScope | null = null,
  ): Sql[] {
    const whereMap: Sql[] = scope
      ? this.resolveJoinedCriteria(scope, options.where, propertyToColumn)
      : this.resolveCriteriaWhere(options.where, propertyToColumn);

    // The key-count check in validateUpdateManyInput cannot see a criteria
    // that resolves to no predicate at all — `{ OR: [] }`, `{ status:
    // undefined }` — and the tenant / STI / soft-delete predicates appended
    // below would then be the entire WHERE, turning the call into a
    // table-wide update. Guard on the user's predicates alone.
    if (whereMap.length === 0) {
      throw new DeleteWithoutConditionsError("Update");
    }

    const tenantUpdateWhere = this.writeTenantWhere(entity, scope);
    if (tenantUpdateWhere) {
      whereMap.push(tenantUpdateWhere);
    }

    const updateSti = this.stiDiscriminatorClause(entity);
    if (updateSti) {
      whereMap.push(updateSti);
    }

    const updateDeletedAt = this.resolver.getDeletedAtColumn(entity);
    if (updateDeletedAt && !options.withDeleted) {
      whereMap.push(
        Conditions.isNull(this.writeColumnRef(scope, updateDeletedAt)),
      );
    }

    return whereMap;
  }

  async updateMany<T>(
    entity: ClazzType<T>,
    data: UpdateData<T>,
    options: UpdateManyOptions<T>,
  ): Promise<{ affected: number }> {
    return this.runUpdateMany(entity, data, options, "updateMany()");
  }

  /**
   * The criteria update both `updateMany()` and `update()` run.
   *
   * @param site - The method the caller called, for the bind-guard message.
   */
  private async runUpdateMany<T>(
    entity: ClazzType<T>,
    data: UpdateData<T>,
    options: UpdateManyOptions<T>,
    site: string,
  ): Promise<{ affected: number }> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    this.validateUpdateManyInput(entity, metadata, data, options);

    return this.ctx.executeInTransaction(async (session) => {
      const updatePropToCol = this.ctx.buildPropertyToColumnMap(metadata);

      const tenantUpdateWhere = this.ctx.buildTenantWhereClause(entity);
      const setEntries = this.buildUpdateManySetClauses(
        entity,
        metadata,
        data,
        updatePropToCol,
        tenantUpdateWhere ? this.ctx.resolveTenantColumnName(entity) : null,
        site,
      );
      if (setEntries.length === 0) {
        return { affected: 0 };
      }
      this.appendVersionIncrement(entity, setEntries);

      // A JOINED child's columns span two tables: its update matches keys
      // across both, then writes each table by key (see updateJoinedRows).
      const joined = this.isJoinedChild(entity)
        ? this.joinedWriteScope(entity, metadata)
        : null;
      const whereMap = this.buildUpdateManyWhereClauses(
        entity,
        options,
        updatePropToCol,
        joined,
      );

      const orderBySql = this.dmlSqlBuilder.buildUpdateOrderBy(
        options.orderBy,
        updatePropToCol,
        joined?.qualify,
      );

      const tables = this.resolveWriteTables(entity, metadata);
      this.assertTpcWriteHasNoLimit(entity, tables, orderBySql, options.limit, site);

      // Criteria-based update events. Mirrors delete()'s eventEmitter channel:
      // listeners registered via `em.on("beforeUpdate"/"afterUpdate")` receive
      // the entity class + the SET payload. The EntitySubscriber UpdateEvent
      // channel stays save()-only because it contracts a single hydrated row
      // plus a `databaseEntity` snapshot, neither of which exists for a bulk
      // criteria update.
      await this.eventEmitter.emit("beforeUpdate", {
        entity,
        data: data as Record<string, unknown>,
      });

      const affected = joined
        ? await this.updateJoinedRows(
            entity,
            joined,
            setEntries,
            whereMap,
            session,
            orderBySql,
            options.limit,
          )
        : await this.executePerTable(
            entity,
            tables,
            (tableName) =>
              this.dmlSqlBuilder.buildUpdateSql(
                { ...metadata, name: tableName },
                entity.name,
                setEntries.map((entry) => entry.clause),
                whereMap,
                orderBySql,
                options.limit,
              ),
            session,
          );

      if (affected > 0) {
        await this.eventEmitter.emit("afterUpdate", {
          entity,
          data: data as Record<string, unknown>,
          affected,
        });
      }

      return { affected };
    });
  }
  async increment<T>(
    entity: ClazzType<T>,
    where: WhereClause<T>,
    column: keyof T & string,
    by: number = 1,
  ): Promise<{ affected: number }> {
    return this.applyNumericDelta(entity, where, column, by, "+");
  }

  async decrement<T>(
    entity: ClazzType<T>,
    where: WhereClause<T>,
    column: keyof T & string,
    by: number = 1,
  ): Promise<{ affected: number }> {
    return this.applyNumericDelta(entity, where, column, by, "-");
  }

  /**
   * Whether the inserted item holds its key already. An auto-increment key
   * on an INSERT is unset or `0`, which MySQL replaces with a new one, and
   * a raw `sql` fragment only names the key. A relation's key goes over the
   * one the item states.
   */
  private statesKey<T>(op: SaveOperation<T>, col: ColumnMetadata = op.pk): boolean {
    const value = op.itemFields[this.ctx.propKey(col)];
    return (
      !col.options?.autoIncrement &&
      !op.relatedKey.has(col) &&
      value != null &&
      !isSqlFragment(value)
    );
  }

  /** A key the driver gave, as an entity holds it; a raw `sql` fragment has no value to convert. */
  private entityKey(entity: ClazzType<any>, pk: ColumnMetadata, value: unknown): unknown {
    if (value === undefined || value === null || isSqlFragment(value)) return value;
    // The range of keys a batch derives is counted in BigInt.
    const given =
      typeof value === "bigint" && pk.options?.type !== "bigint" ? Number(value) : value;
    const read = columnMetadataRead(pk, entity.name);
    return read ? read(given) : given;
  }

  /**
   * The afterInsert contract is "the entity now has its ID" — hooks,
   * subscribers, and the event payload all receive the original input
   * instance, so the DB-generated key must be written back onto it before
   * they fire. Skips app-provided keys (uuid strategies, manual PKs).
   */
  private assignGeneratedPk(
    item: unknown,
    pkProp: string,
    value: unknown,
  ): void {
    if (value == null || item == null) return;
    const record = item as Record<string, unknown>;
    if (record[pkProp] == null) record[pkProp] = value;
  }

  /**
   * Shared implementation behind {@link increment} / {@link decrement}.
   *
   * Resolves `column` to its DB column (NamingStrategy-aware) and escapes it so
   * the right-hand side references the real column — `<col> = <col> + ?` — then
   * binds `by` as a parameter via `sql-template-tag` (never string-concatenated)
   * and delegates to {@link update} for the actual statement.
   */
  private async applyNumericDelta<T>(
    entity: ClazzType<T>,
    where: WhereClause<T>,
    column: keyof T & string,
    by: number,
    operator: "+" | "-",
  ): Promise<{ affected: number }> {
    if (typeof by !== "number" || !Number.isFinite(by)) {
      throw new InvalidQueryError(
        `increment/decrement amount must be a finite number, got ${String(by)}`,
      );
    }

    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    // Map the entity property to its escaped DB column for the RHS reference.
    // update() maps the LHS key the same way, so both sides stay consistent.
    const propToCol = this.ctx.buildPropertyToColumnMap(metadata);
    const wrappedColumn = this.ctx.wrap(propToCol.get(column) ?? column);

    const expression =
      operator === "+"
        ? sql`${raw(wrappedColumn)} + ${by}`
        : sql`${raw(wrappedColumn)} - ${by}`;

    // Build the SET map as { [property]: <Sql expression> }. update() accepts
    // raw Sql values and renders them as the SET right-hand side verbatim,
    // while still applying the @Version auto-increment for versioned entities.
    const data: UpdateData<T> = {};
    (data as Record<string, Sql>)[column] = expression;

    return this.update(entity, where, data);
  }

  buildBuilderUpdateSql<T>(
    entity: ClazzType<T>,
    setMap: Sql[],
    whereConditions: Sql[],
    orderBySql: Sql | undefined,
    limit: number | undefined,
  ): Sql {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }
    if (whereConditions.length === 0) {
      throw new DeleteWithoutConditionsError("Update");
    }
    return this.dmlSqlBuilder.buildUpdateSql(
      metadata,
      entity.name,
      setMap,
      whereConditions,
      orderBySql,
      limit,
    );
  }

  async executeBuilderUpdate<T>(
    entity: ClazzType<T>,
    setEntries: Sql[],
    whereConditions: Sql[],
    orderBySql: Sql | undefined,
    limit: number | undefined,
    setColumns: readonly string[] = [],
  ): Promise<{ affected: number }> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }
    if (whereConditions.length === 0) {
      throw new DeleteWithoutConditionsError("Update");
    }
    this.ctx.assertTenantColumnNotInSetColumns(entity, setColumns);
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        throw new InvalidQueryError(
          `UpdateQueryBuilder.limit must be a non-negative integer, got ${String(limit)}`,
        );
      }
    }

    return this.ctx.executeInTransaction(async (session) => {
      let mergedSetMap = setEntries;

      // @UpdateTimestamp auto-inject (same logic as updateMany)
      const updateTsColName = this.resolver.getUpdateTimestampColumn(entity);
      if (updateTsColName) {
        const wrappedTs = this.ctx.wrap(updateTsColName);
        const hasExplicit = setEntries.some((s) =>
          s.text?.includes(wrappedTs),
        );
        if (!hasExplicit) {
          mergedSetMap = [
            ...setEntries,
            sql`${raw(wrappedTs)} = ${bindParam(new Date())}`,
          ];
        }
      }

      if (mergedSetMap.length === 0) {
        return { affected: 0 };
      }

      const whereMap = [...whereConditions];
      const tenantWhere = this.ctx.buildTenantWhereClause(entity);
      if (tenantWhere) {
        whereMap.push(tenantWhere);
      }
      const subtypeWhere = this.stiDiscriminatorClause(entity);
      if (subtypeWhere) {
        whereMap.push(subtypeWhere);
      }

      const tables = this.resolveWriteTables(entity, metadata);
      this.assertTpcWriteHasNoLimit(entity, tables, orderBySql, limit, "UpdateQueryBuilder");

      const affected = await this.executePerTable(
        entity,
        tables,
        (tableName) =>
          this.dmlSqlBuilder.buildUpdateSql(
            { ...metadata, name: tableName },
            entity.name,
            mergedSetMap,
            whereMap,
            orderBySql,
            limit,
          ),
        session,
      );
      return { affected };
    });
  }

  async softDelete<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    const deletedAtColumn = this.resolver.getDeletedAtColumn(entity);
    if (!deletedAtColumn) {
      throw new InvalidQueryError(
        `Entity "${entity.name}" does not have a @DeletedAt column. Use delete() instead.`,
        `Add @DeletedAt() decorator to a Date column in "${entity.name}" to enable soft delete.`,
      );
    }

    this.ctx.validateCriteriaKeys(metadata, criteria, entity.name);
    this.assertCriteriaHasPredicate(metadata, criteria, "Soft delete");

    return this.ctx.executeInTransaction(async (session) => {
      // Criteria-based soft-delete events. Symmetrical with delete()'s
      // before/afterDelete: both fire the eventEmitter channel and the
      // EntitySubscriber channel with a DeleteEvent (entityClass + criteria).
      await this.eventEmitter.emit("beforeSoftDelete", { entity, data: criteria });
      await this.ctx.notifySubscribers(entity, "beforeSoftDelete", {
        entityClass: entity,
        criteria,
        manager: this.ctx.getManager(),
      } as DeleteEvent<T>);

      // cascade remove, soft-delete flavour — before the parent UPDATE, while
      // the parents still read as live. Same session publication as delete()
      // (#414) so the children roll back with the parent.
      await runInSession(session, () =>
        this.cascadeHandler.cascadeSoftDeleteOneToMany(entity, criteria),
      );

      const sdPropToCol = this.ctx.buildPropertyToColumnMap(metadata);
      // A JOINED child's criteria may name either table: stamp by matched key.
      const joined = this.isJoinedChild(entity)
        ? this.joinedWriteScope(entity, metadata)
        : null;
      const whereMap: Sql[] = joined
        ? this.resolveJoinedCriteria(joined, criteria, sdPropToCol)
        : this.resolveCriteriaWhere(criteria, sdPropToCol);

      if (whereMap.length === 0) {
        throw new DeleteWithoutConditionsError("Soft delete");
      }

      // Tenant scoping — added after the empty-criteria guard so the user
      // still needs to specify a target, and the tenant filter narrows it.
      const tenantSoftDeleteWhere = this.writeTenantWhere(entity, joined);
      if (tenantSoftDeleteWhere) {
        whereMap.push(tenantSoftDeleteWhere);
      }

      // STI: only trash rows of the requested subtype (mirrors delete()).
      const softDeleteSti = this.stiDiscriminatorClause(entity);
      if (softDeleteSti) {
        whereMap.push(softDeleteSti);
      }

      // Only stamp rows that are still active. Re-soft-deleting an already
      // trashed row would overwrite its original deleted_at timestamp, and
      // `affected` should report newly-deleted rows only.
      whereMap.push(
        Conditions.isNull(this.writeColumnRef(joined, deletedAtColumn)),
      );

      // SQLite's datetime('now') renders UTC without a zone marker, and the
      // read-side parser decodes zone-less text as local time — so the stamp
      // came back shifted by the process offset. strftime with an explicit Z
      // (and milliseconds) is the same DB clock in the format the reader
      // decodes as UTC; MySQL/PostgreSQL NOW() is already typed, so the driver
      // hands it back as a correct Date.
      const nowExpr = this.ctx.isSqlite()
        ? raw("strftime('%Y-%m-%dT%H:%M:%fZ','now')")
        : raw("NOW()");
      const stamp: SetEntry = {
        column: deletedAtColumn,
        clause: sql`${raw(this.ctx.wrap(deletedAtColumn))} = ${nowExpr}`,
      };
      const affected = joined
        ? await this.updateJoinedRows(entity, joined, [stamp], whereMap, session)
        : await this.executePerTable(
            entity,
            this.resolveWriteTables(entity, metadata),
            (tableName) =>
              sql`UPDATE ${raw(this.ctx.wrapTable(tableName))} SET ${stamp.clause} WHERE ${join(whereMap, " AND ")}`,
            session,
          );

      // Nothing was trashed when no live row matched: no after-event.
      if (affected > 0) {
        await this.eventEmitter.emit("afterSoftDelete", { entity, data: criteria, affected });
        await this.ctx.notifySubscribers(entity, "afterSoftDelete", {
          entityClass: entity,
          criteria,
          manager: this.ctx.getManager(),
          affected,
        } as DeleteEvent<T>);
      }

      return { affected };
    });
  }

  async restore<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<DeleteResult> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    const deletedAtColumn = this.resolver.getDeletedAtColumn(entity);
    if (!deletedAtColumn) {
      throw new InvalidQueryError(
        `Entity "${entity.name}" does not have a @DeletedAt column. Cannot restore.`,
        `Add @DeletedAt() decorator to a Date column in "${entity.name}" to enable soft delete/restore.`,
      );
    }

    this.ctx.validateCriteriaKeys(metadata, criteria, entity.name);
    this.assertCriteriaHasPredicate(metadata, criteria, "Restore");

    return this.ctx.executeInTransaction(async (session) => {
      // Criteria-based restore events — symmetrical with softDelete's.
      await this.eventEmitter.emit("beforeRestore", { entity, data: criteria });
      await this.ctx.notifySubscribers(entity, "beforeRestore", {
        entityClass: entity,
        criteria,
        manager: this.ctx.getManager(),
      } as DeleteEvent<T>);

      // Revive the children the softDelete cascade trashed — before the
      // parent UPDATE, so the handler can still tell which parents are
      // soft-deleted (see cascadeRestoreOneToMany).
      await runInSession(session, () =>
        this.cascadeHandler.cascadeRestoreOneToMany(entity, criteria),
      );

      const restorePropToCol = this.ctx.buildPropertyToColumnMap(metadata);
      // Same key-first route as softDelete for a JOINED child.
      const joined = this.isJoinedChild(entity)
        ? this.joinedWriteScope(entity, metadata)
        : null;
      const whereMap: Sql[] = joined
        ? this.resolveJoinedCriteria(joined, criteria, restorePropToCol)
        : this.resolveCriteriaWhere(criteria, restorePropToCol);

      if (whereMap.length === 0) {
        throw new DeleteWithoutConditionsError("Restore");
      }

      // Tenant scoping — symmetrical with softDelete so restore can only
      // bring back rows belonging to the active tenant.
      const tenantRestoreWhere = this.writeTenantWhere(entity, joined);
      if (tenantRestoreWhere) {
        whereMap.push(tenantRestoreWhere);
      }

      // STI: only revive rows of the requested subtype (mirrors delete()).
      const restoreSti = this.stiDiscriminatorClause(entity);
      if (restoreSti) {
        whereMap.push(restoreSti);
      }

      // Only revive rows that are actually soft-deleted. Restoring an active
      // row is a pointless write and inflates `affected` with rows that were
      // never deleted.
      whereMap.push(
        Conditions.isNotNull(this.writeColumnRef(joined, deletedAtColumn)),
      );

      const revive: SetEntry = {
        column: deletedAtColumn,
        clause: sql`${raw(this.ctx.wrap(deletedAtColumn))} = NULL`,
      };
      const affected = joined
        ? await this.updateJoinedRows(entity, joined, [revive], whereMap, session)
        : await this.executePerTable(
            entity,
            this.resolveWriteTables(entity, metadata),
            (tableName) =>
              sql`UPDATE ${raw(this.ctx.wrapTable(tableName))} SET ${revive.clause} WHERE ${join(whereMap, " AND ")}`,
            session,
          );

      if (affected > 0) {
        await this.eventEmitter.emit("afterRestore", { entity, data: criteria, affected });
        await this.ctx.notifySubscribers(entity, "afterRestore", {
          entityClass: entity,
          criteria,
          manager: this.ctx.getManager(),
          affected,
        } as DeleteEvent<T>);
      }

      return { affected };
    });
  }

  /**
   * The column plan an INSERT ... ON CONFLICT runs with, shared by upsert(),
   * insertIgnore() and batchUpsert().
   *
   * The conflict target defaults to the primary key; an entity without one
   * and without an explicit target cannot express a conflict at all, so that
   * throws. `isInsertable` is the only part that differs between the callers:
   * a single-row upsert asks what one payload defines, a batch asks the union
   * over its items.
   *
   * Returns null when no column is insertable — the caller reports 0 affected
   * rows rather than emitting a statement. An empty `wrappedUpdate` still
   * emits the INSERT; on conflict it writes nothing of the caller's (DO
   * NOTHING, or only the soft-delete revive).
   *
   * The primary key identifies the stored row and is never assigned, exactly
   * as in save()'s UPDATE — a seeded UUID in the SET list would replace it.
   * `@CreateTimestamp` keeps the stored creation time and `@Version` counts up
   * from the stored version whatever the payload says (the lock is not
   * checked — that is save()'s job). `@UpdateTimestamp` takes the inserted
   * row's value, and a `@DeletedAt` the payload does not state is cleared, so
   * the upserted row is live whichever branch ran. These managed assignments
   * never count as something to write on their own: a payload naming only its
   * conflict key leaves a live conflicting row untouched and only revives a
   * soft-deleted one. A `@UpdateTimestamp` or `@DeletedAt` the caller states
   * (`statedByCaller`) is the caller's column like any other — a
   * `{ key, updatedAt }` touch still updates the row.
   *
   * A `@ManyToOne` key the rows state (`statesFk`) whose join column no
   * `@Column` declares is named after the declared columns and, like them,
   * assigned on conflict unless it is part of the conflict target. A declared
   * join column needs nothing here: {@link seededUpsertRows} already filled it
   * from the relation.
   */
  private buildUpsertPlan<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    conflictColumns: string[] | undefined,
    isInsertable: (col: ColumnMetadata) => boolean,
    tenantColumnName: string | null,
    statedByCaller: (col: ColumnMetadata) => boolean,
    statesFk: (rel: ForeignKeyRelation, part: number) => boolean,
  ): UpsertPlan | null {
    const pkColumns = metadata.columns
      .filter((col: ColumnMetadata) => col.options?.primary)
      .map((col: ColumnMetadata) => col.name);

    const resolvedConflictColumns = conflictColumns
      ? this.conflictColumnNames(entity, metadata, conflictColumns, "conflictColumns")
      : pkColumns;
    if (resolvedConflictColumns.length === 0) {
      throw new PrimaryKeyNotFoundError(entity.name);
    }

    const computedCols = this.ctx.getComputedColumnNames(entity);
    const insertableColumns = metadata.columns.filter(
      (col: ColumnMetadata) =>
        !computedCols.has(col.name) && isInsertable(col),
    );
    const insertableNames = new Set(
      insertableColumns.map((col: ColumnMetadata) => col.name),
    );
    const fkColumns: FkColumnBinding[] = mergeSharedFkBindings(
      this.resolver
        .resolveForeignKeyRelations(entity)
        .flatMap((rel) =>
          fkParts(rel).flatMap(({ joinColumn, part }) =>
            !insertableNames.has(joinColumn) && statesFk(rel, part)
              ? [{ joinColumn, relMeta: rel, part }]
              : [],
          ),
        ),
    );
    if (insertableColumns.length === 0 && fkColumns.length === 0) {
      return null;
    }

    const conflictSet = new Set(resolvedConflictColumns);
    // A managed column the conflict branch may assign: declared, and not
    // itself part of the conflict target.
    const assignable = (name: string | null): name is string =>
      name !== null &&
      !conflictSet.has(name) &&
      metadata.columns.some((col: ColumnMetadata) => col.name === name);
    const createTsCol = this.resolver.getCreateTimestampColumn(entity);
    const versionCol = this.resolver.getVersionColumn(entity);
    const deletedAtCol = this.resolver.getDeletedAtColumn(entity);
    const updateTsColumn = metadata.columns.find(
      (col: ColumnMetadata) =>
        col.name === this.resolver.getUpdateTimestampColumn(entity),
    );
    // Refreshed by the ORM only when the caller left it to the ORM.
    const managedUpdateTs =
      updateTsColumn && !statedByCaller(updateTsColumn)
        ? updateTsColumn.name
        : null;
    const managedNames = new Set([createTsCol, managedUpdateTs, versionCol]);

    const discriminator = this.discriminatorBinding(entity, insertableColumns);

    // The tenant discriminator is written on INSERT and never on conflict:
    // `tenant_id = EXCLUDED.tenant_id` is exactly how a conflicting row used
    // to change hands. Neither is the STI discriminator — upserting through
    // the root must not turn a stored subtype row into a root row.
    const updateColumnNames = insertableColumns
      .filter((col: ColumnMetadata) => !col.options?.primary)
      // A UUID the ORM generated for this INSERT is not the caller's value:
      // assigning it on conflict would replace the stored one every time.
      .filter(
        (col: ColumnMetadata) =>
          !this.isClientGenerated(col) || statedByCaller(col),
      )
      .map((col: ColumnMetadata) => col.name)
      .concat(fkColumns.map((fk) => fk.joinColumn))
      .filter(
        (name) =>
          !conflictSet.has(name) &&
          name !== tenantColumnName &&
          name !== discriminator?.columnName &&
          !managedNames.has(name),
      );

    const wrapAll = (names: (string | null)[]) =>
      names.filter(assignable).map((name) => this.ctx.wrap(name));

    return {
      insertableColumns,
      fkColumns,
      tableName: this.ctx.wrapTable(metadata.name),
      wrappedColumns: insertableColumns
        .map((col: ColumnMetadata) => col.name)
        .concat(fkColumns.map((fk) => fk.joinColumn))
        .concat(
          discriminator && discriminator.declaredAt === undefined
            ? [discriminator.columnName]
            : [],
        )
        .map((name) => this.ctx.wrap(name)),
      wrappedConflict: resolvedConflictColumns.map((name) =>
        this.ctx.wrap(name),
      ),
      wrappedUpdate: updateColumnNames.map((name) => this.ctx.wrap(name)),
      conflictNames: resolvedConflictColumns,
      discriminator,
      managed: {
        existingRowRef: this.ctx.wrap(metadata.name),
        refresh: wrapAll(
          managedUpdateTs && insertableNames.has(managedUpdateTs)
            ? [managedUpdateTs]
            : [],
        ),
        increment: wrapAll([versionCol]),
        reset: wrapAll(
          deletedAtCol && !insertableNames.has(deletedAtCol)
            ? [deletedAtCol]
            : [],
        ),
      },
    };
  }

  /**
   * Plain-object copies of upsert payloads with the values the ORM fills in:
   * the tenant column, then client-side UUID keys, `@CreateTimestamp` /
   * `@UpdateTimestamp` and the `@Version` seed (see
   * {@link applyBatchGeneratedValues}).
   *
   * Unlike insertMany(), nothing is written back onto the caller's objects:
   * on conflict the stored row keeps its own key, creation time and version,
   * so a seeded `version: 1` on the payload would be a lie. Column values are
   * read through the property key, so an accessor defined on the entity's
   * prototype is captured too.
   *
   * A `@ManyToOne` whose join column is also a declared `@Column` writes
   * through that column: the key the relation states replaces its value, as
   * insertMany() and save() do.
   */
  private seededUpsertRows<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): Partial<T>[] {
    const relations = this.resolver.resolveForeignKeyRelations(entity);
    const declaredFks = relations.flatMap((rel) =>
      fkParts(rel).flatMap(({ joinColumn, part }) => {
        const column = metadata.columns.find((col: ColumnMetadata) => col.name === joinColumn);
        return column ? [{ rel, part, column }] : [];
      }),
    );
    const tenantColumnName = this.ctx.resolveTenantColumnName(entity);
    const keyProperties = relations.map((rel) => this.keyPropertiesOf(rel, metadata.columns, tenantColumnName));
    const rows = items.map((item) => {
      const source = fieldsOf(item);
      const row: EntityFields = { ...source };
      for (const col of metadata.columns) {
        const key = this.ctx.propKey(col);
        if (row[key] === undefined && source[key] !== undefined) {
          row[key] = source[key];
        }
      }
      for (const [i, rel] of relations.entries()) {
        if (isEmptyBesideKey(rel, row, keyProperties[i])) row[rel.propertyKey] = undefined;
      }
      for (const { rel, part, column } of declaredFks) {
        const key = this.ctx.propKey(column);
        if (column.name === tenantColumnName) {
          this.ctx.assertSameTenant(entity, rel.propertyKey, this.resolveFkValue(rel, row, part));
          continue;
        }
        if (!this.takesRelatedKey(rel, part, row, key)) continue;
        const fkValue = this.resolveFkValue(rel, row, part);
        if (fkValue === undefined) continue;
        // The statement converts a declared column's value, so the key of a
        // related object is put in that form. A key given bare, or under
        // the relation's shadow property, is left to the statement.
        const related = row[rel.propertyKey];
        const isObject = !!related && typeof related === "object";
        if (isObject && this.resolveFkValue(rel, { [rel.propertyKey]: related }, part) !== undefined) {
          row[key] = carriedKeyValue(entity, column, fkValue);
        } else {
          row[key] = isObject || related === undefined ? row[shadowField(rel, row, part)] : fkValue;
        }
      }
      return row as Partial<T>;
    });
    if (this.ctx.getTenantColumnConfig()) {
      for (const row of rows) {
        this.ctx.applyTenantColumnOnInsert(entity, row);
      }
    }
    this.applyBatchGeneratedValues(entity, metadata.columns, rows);
    return rows;
  }

  /** A column whose value the ORM generates client-side (`uuid` / `uuid-v7`). */
  private isClientGenerated(col: ColumnMetadata): boolean {
    const strategy = col.options?.generationStrategy;
    return strategy === "uuid" || strategy === "uuid-v7";
  }

  /**
   * Whether any payload states a value for a declared, non-computed column or
   * a `@ManyToOne` key.
   *
   * Values the ORM fills in do not count: a payload naming nothing the upsert
   * family writes — only unknown keys, say — is reported as 0 affected rows
   * instead of inserting a row made of generated values alone.
   */
  private statesAnyUpsertColumn<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
  ): boolean {
    const computedCols = this.ctx.getComputedColumnNames(entity);
    return (
      metadata.columns.some(
        (col: ColumnMetadata) =>
          !computedCols.has(col.name) &&
          items.some((item) => this.statesUpsertValue(col, item)),
      ) || this.statesAnyForeignKey(entity, items)
    );
  }

  /**
   * One upsert row's bound values, parallel to `plan.wrappedColumns`: the
   * declared columns through their write transforms, then the `@ManyToOne`
   * keys — NULL wherever a batch row states nothing — then the discriminator.
   */
  private upsertRowValues(
    plan: UpsertPlan,
    rowFields: EntityFields,
    site: string,
  ): unknown[] {
    const values = plan.insertableColumns
      .map(
        (col: ColumnMetadata) =>
          this.ctx.applyWriteTransform(
            col,
            rowFields[this.ctx.propKey(col)],
            site,
          ) ?? null,
      )
      .concat(
        plan.fkColumns.map(
          (fk) => this.fkBindingValue(fk, rowFields) ?? null,
        ),
      );
    const { discriminator } = plan;
    if (discriminator?.declaredAt !== undefined) {
      values[discriminator.declaredAt] = discriminator.value;
    } else if (discriminator) {
      values.push(discriminator.value);
    }
    return values;
  }

  /**
   * The rows of a batch whose conflict branch can only revive soft-deleted
   * rows, with a repeated conflict key collapsed to its first row.
   *
   * That branch is a DO UPDATE, and PostgreSQL rejects a statement whose DO
   * UPDATE reaches a row the same statement already inserted ("ON CONFLICT DO
   * UPDATE command cannot affect row a second time") even when its WHERE
   * would skip the row. A repeat carries nothing of the caller's to write, so
   * dropping it changes no stored value. Rows with a NULL key never conflict
   * and are all kept.
   */
  private uniqueByConflictKey<T>(
    metadata: EntityScannerMetadata,
    plan: UpsertPlan,
    rows: Partial<T>[],
  ): Partial<T>[] {
    // A key part is read as the row binds it: a declared column through its
    // property, an undeclared `@ManyToOne` join column through the relation.
    const keyReaders = plan.conflictNames.map(
      (name): ((fields: EntityFields) => unknown) | undefined => {
        const column = metadata.columns.find(
          (col: ColumnMetadata) => col.name === name,
        );
        if (column) return (fields) => fields[this.ctx.propKey(column)];
        const fk = plan.fkColumns.find((binding) => binding.joinColumn === name);
        if (fk) return (fields) => this.fkBindingValue(fk, fields);
        return undefined;
      },
    );
    if (keyReaders.some((read) => !read)) return rows;
    const seen = new Set<string>();
    return rows.filter((row) => {
      const fields = fieldsOf(row);
      const values = keyReaders.map((read) => read!(fields));
      if (values.some((value) => value === null || value === undefined)) {
        return true;
      }
      const key = JSON.stringify(values, (_k, value) =>
        typeof value === "bigint" ? `${value}n` : value,
      );
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Warns once per entity class when an upsert payload states a `@Version`
   * value. upsert() does not check the optimistic lock: the value is stored
   * only when the row is inserted, and a conflicting row counts up from its
   * stored version instead.
   */
  private warnIfUpsertVersionIgnored<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
    method: "upsert" | "batchUpsert",
  ): void {
    if (this.upsertVersionWarnedEntities.has(entity)) return;
    const versionCol = this.resolver.getVersionColumn(entity);
    if (!versionCol) return;
    const column = metadata.columns.find(
      (col: ColumnMetadata) => col.name === versionCol,
    );
    if (!column) return;
    const key = this.ctx.propKey(column);
    if (!items.some((item) => fieldsOf(item)[key] != null)) return;

    this.upsertVersionWarnedEntities.add(entity);
    this.ctx.getLogger().warn(
      `${method}() on '${entity.name}' was given a @Version value for "${key}". ` +
        `Upserts do not check the optimistic lock: the value is used only when the row is inserted, ` +
        `and a conflicting row keeps counting from its stored version. ` +
        `Use save() to reject a stale version. Warned once per entity class.`,
    );
  }

  /**
   * Warns once per entity class when an upsert or insertIgnore() on MySQL /
   * MariaDB writes a unique key its conflict target does not cover. Those
   * databases name no conflict target: `ON DUPLICATE KEY UPDATE` and
   * `INSERT IGNORE` react to a duplicate on any unique key. A row that
   * duplicates such a key updates the row holding it (insertIgnore() skips
   * the row), where PostgreSQL and SQLite reject it. The keys are the ones
   * the entity declares: the primary key, each `@UniqueIndex` and the join
   * column of each owning `@OneToOne`.
   */
  private warnIfConflictTargetIgnored<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    plan: UpsertPlan,
    method: "upsert" | "batchUpsert" | "insertIgnore",
  ): void {
    if (!this.ctx.isMySqlFamily()) return;
    if (this.conflictTargetWarnedEntities.has(entity)) return;
    const written = new Set([
      ...plan.insertableColumns.map((col: ColumnMetadata) => col.name),
      ...plan.fkColumns.map((fk) => fk.joinColumn),
    ]);
    const keys = declaredUniqueKeys(
      entity,
      metadata.columns,
      this.keyColumnMap(entity, metadata),
      this.resolver.resolveOneToOneMetadata(entity),
    );
    const key = uniqueKeyOutsideTarget(keys, plan.conflictNames, written);
    if (!key) return;

    this.conflictTargetWarnedEntities.add(entity);
    const outcome =
      method === "insertIgnore"
        ? "is skipped"
        : "updates the row that holds it";
    this.ctx.getLogger().warn(
      `${method}() on '${entity.name}' targets (${plan.conflictNames.join(", ")}), ` +
        `but MySQL and MariaDB check every unique key: a row that duplicates (${key.join(", ")}) ${outcome}, ` +
        `where PostgreSQL and SQLite reject it. Warned once per entity class.`,
    );
  }

  /**
   * The tenant guard an upsert's conflict branch runs under, or null when the
   * entity is not tenant-scoped in this context.
   *
   * `predicate` reads the *existing* row — `"orders"."tenant_id" = ?` — which
   * PostgreSQL requires to be table-qualified inside `DO UPDATE … WHERE`
   * (a bare column there is ambiguous against `excluded`), and which must use
   * the bare table name even when the table itself is schema-qualified.
   * `tableRef` is that same bare reference, for MySQL's per-assignment form.
   */
  private buildUpsertTenantGuard<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
  ): UpsertTenantGuard | null {
    const columnName = this.ctx.resolveTenantColumnName(entity);
    if (!columnName) return null;
    const predicate = this.ctx.buildTenantWhereClause(entity, metadata.name);
    if (!predicate) return null;
    return {
      predicate,
      tableRef: this.ctx.wrap(metadata.name),
      columnName,
    };
  }

  /**
   * The guards an upsert's conflict branch runs under: the tenant guard, and
   * for a SINGLE_TABLE child the stored row's discriminator — a conflicting
   * key held by a sibling subtype's row (one table, one key space) must not
   * have that row rewritten with this subtype's columns.
   *
   * `withTenant: false` leaves the tenant out, for the statement
   * `InsertQueryBuilder.build()` shows: tenant scoping applies only on the
   * execute path, the subtype is a property of the statement itself.
   */
  private buildUpsertGuards<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    withTenant = true,
  ): UpsertGuards {
    const tenant = withTenant
      ? this.buildUpsertTenantGuard(entity, metadata)
      : null;
    const subtype =
      this.inheritanceResolver.getSingleTableChildDiscriminator(entity);
    const tableRef = this.ctx.wrap(metadata.name);
    const predicates: Sql[] = [];
    if (tenant) predicates.push(tenant.predicate);
    if (subtype) {
      predicates.push(
        sql`${raw(`${tableRef}.${this.ctx.wrap(subtype.columnName)}`)} = ${subtype.value}`,
      );
    }
    return {
      combined:
        predicates.length > 0
          ? { predicate: join(predicates, " AND "), tableRef }
          : null,
      tenant,
      subtype,
    };
  }

  /**
   * Warns once per entity when a guarded upsert wrote fewer rows than it was
   * given — the conflicting row belongs to another tenant or, for a
   * SINGLE_TABLE child, to another subtype, and was skipped. PostgreSQL and
   * SQLite report one row per write, so the shortfall is a real signal there;
   * MySQL's 0/1/2 convention conflates "blocked" with "value-identical", so
   * it is not inspected.
   */
  private warnIfUpsertSuppressed<T>(
    entity: ClazzType<T>,
    guards: UpsertGuards,
    plan: UpsertPlan,
    affected: number,
    expected: number,
  ): void {
    if (!guards.combined || this.ctx.isMySqlFamily()) return;
    // A statement that degraded to DO NOTHING skips a conflicting row whoever
    // owns it, so a shortfall there says nothing about the guards.
    if (plan.wrappedUpdate.length === 0) return;
    if (affected >= expected) return;
    if (!guards.subtype) {
      this.ctx.warnTenantUpsertSuppressed(entity, guards.tenant!.columnName);
      return;
    }
    if (this.upsertSubtypeWarnedEntities.has(entity)) return;
    this.upsertSubtypeWarnedEntities.add(entity);
    const { columnName, value } = guards.subtype;
    const owner = guards.tenant
      ? `another tenant, or to another subtype (its ${columnName} is not '${value}')`
      : `another subtype (its ${columnName} is not '${value}')`;
    this.ctx.getLogger().warn(
      `upsert on '${entity.name}' skipped at least one row whose conflicting key belongs to ${owner} — ` +
        `the conflict branch never rewrites such a row, so it is reported as not affected. ` +
        `Warned once per entity class.`,
    );
  }

  /**
   * Whether one row's payload states a value for a column. An auto-increment
   * column is only named when the payload gives it a real value — binding
   * NULL there would fight the sequence.
   */
  private statesUpsertValue<T>(col: ColumnMetadata, data: Partial<T>): boolean {
    const value = fieldsOf(data)[this.ctx.propKey(col)];
    if (col.options?.autoIncrement && (value === null || value === undefined)) {
      return false;
    }
    return value !== undefined;
  }

  async upsert<T>(
    entity: ClazzType<T>,
    data: Partial<T>,
    conflictColumns?: string[],
  ): Promise<{ affected: number }> {
    entity = rowClassOf(entity, data);
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    this.assertNotJoinedChild(entity, "upsert");
    this.ctx.validateWriteInputKeys(entity, metadata, [data], "upsert");
    if (!this.statesAnyUpsertColumn(entity, metadata, [data])) {
      return { affected: 0 };
    }
    this.warnIfUpsertVersionIgnored(entity, metadata, [data], "upsert");
    const [row] = this.seededUpsertRows(entity, metadata, [data]);

    const guards = this.buildUpsertGuards(entity, metadata);
    const plan = this.buildUpsertPlan(
      entity,
      metadata,
      conflictColumns,
      (col) => this.statesUpsertValue(col, row),
      guards.tenant?.columnName ?? null,
      (col) => this.statesUpsertValue(col, data),
      (rel, part) => this.resolveFkValue(rel, fieldsOf(row), part) !== undefined,
    );
    if (!plan) {
      return { affected: 0 };
    }
    this.warnIfConflictTargetIgnored(entity, metadata, plan, "upsert");

    return this.ctx.executeInTransaction(async (session) => {
      const columnValues = this.upsertRowValues(plan, fieldsOf(row), "upsert()");

      const upsertSql = this.dmlSqlBuilder.buildUpsertQuery(
        plan.tableName,
        plan.wrappedColumns,
        columnValues,
        plan.wrappedConflict,
        plan.wrappedUpdate,
        guards.combined,
        plan.managed,
      );

      const queryResult = (await session.query(upsertSql)) as DriverExecResult;
      const affected = this.affectedCount(queryResult);
      this.warnIfUpsertSuppressed(entity, guards, plan, affected, 1);
      return { affected };
    });
  }

  async insertIgnore<T>(
    entity: ClazzType<T>,
    data: Partial<T>,
    conflictColumns?: string[],
  ): Promise<{ affected: number }> {
    entity = rowClassOf(entity, data);
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    this.assertNotJoinedChild(entity, "insertIgnore");
    this.ctx.validateWriteInputKeys(entity, metadata, [data], "insertIgnore");
    if (!this.statesAnyUpsertColumn(entity, metadata, [data])) {
      return { affected: 0 };
    }
    const [row] = this.seededUpsertRows(entity, metadata, [data]);

    // No DO UPDATE list here: a conflict skips the row, so a plan whose
    // insertable columns are all conflict targets is still a valid statement.
    const plan = this.buildUpsertPlan(
      entity,
      metadata,
      conflictColumns,
      (col) => this.statesUpsertValue(col, row),
      null,
      (col) => this.statesUpsertValue(col, data),
      (rel, part) => this.resolveFkValue(rel, fieldsOf(row), part) !== undefined,
    );
    if (!plan) {
      return { affected: 0 };
    }
    this.warnIfConflictTargetIgnored(entity, metadata, plan, "insertIgnore");

    return this.ctx.executeInTransaction(async (session) => {
      const columnValues = this.upsertRowValues(
        plan,
        fieldsOf(row),
        "insertIgnore()",
      );

      const insertSql = this.dmlSqlBuilder.buildInsertIgnoreQuery(
        plan.tableName,
        plan.wrappedColumns,
        columnValues,
        plan.wrappedConflict,
      );

      const queryResult = (await session.query(insertSql)) as DriverExecResult;
      if (this.ctx.isMySqlFamily()) {
        await refuseDowngradedInsertErrors(session, queryResult, "insertIgnore()");
      }
      return { affected: this.affectedCount(queryResult) };
    });
  }

  async batchUpsert<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    conflictColumns?: string[],
  ): Promise<{ affected: number }> {
    const runs = this.singleTableRuns(entity, items, "batchUpsert");
    const counts = await this.writeRuns(runs, (run, session) =>
      this.upsertRun(run.rowClass, run.rows, conflictColumns, session),
    );
    return { affected: totalOf(counts) };
  }

  /** {@link batchUpsert} for rows that are all written as `entity`. */
  private async upsertRun<T>(
    entity: ClazzType<T>,
    items: Partial<T>[],
    conflictColumns?: string[],
    existingSession?: TransactionSessionManager,
  ): Promise<number> {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new EntityMetadataNotFoundError(entity.name);
    }

    if (!this.driver) {
      throw new OrmError(
        OrmErrorCode.NOT_CONNECTED,
        "Driver is not initialized. Call connect() first.",
      );
    }

    this.ctx.validateWriteInputKeys(entity, metadata, items, "batchUpsert");
    if (!this.statesAnyUpsertColumn(entity, metadata, items)) {
      return 0;
    }
    this.warnIfUpsertVersionIgnored(entity, metadata, items, "batchUpsert");
    const seeded = this.seededUpsertRows(entity, metadata, items);

    // One statement per set of stated columns, so each row is written as
    // upsert() writes it (see groupByStatedColumns).
    const guards = this.buildUpsertGuards(entity, metadata);
    const statements = this.groupByStatedColumns(entity, metadata, items, seeded).flatMap(
      (group) => {
        const plan = this.buildUpsertPlan(
          entity,
          metadata,
          conflictColumns,
          (col) => this.statesUpsertValue(col, group.seeded[0]),
          guards.tenant?.columnName ?? null,
          (col) => this.statesUpsertValue(col, group.items[0]),
          (rel, part) =>
            this.resolveFkValue(rel, fieldsOf(group.seeded[0]), part) !== undefined,
        );
        if (!plan) return [];
        this.warnIfConflictTargetIgnored(entity, metadata, plan, "batchUpsert");
        const rows =
          plan.wrappedUpdate.length === 0 && plan.managed.reset.length > 0
            ? this.uniqueByConflictKey(metadata, plan, group.seeded)
            : group.seeded;
        return [{ plan, rows, size: group.items.length }];
      },
    );
    if (statements.length === 0) {
      return 0;
    }

    return this.ctx.executeInTransaction(async (session) => {
      let affected = 0;
      for (const { plan, rows, size } of statements) {
        const valueRows = rows.map((row) => {
          const rowValues: RawValue[] = bindParams(
            this.upsertRowValues(plan, fieldsOf(row), "batchUpsert()"),
          );
          return sql`(${join(rowValues, ", ")})`;
        });

        const upsertSql = this.dmlSqlBuilder.buildBatchUpsertQuery(
          plan.tableName,
          plan.wrappedColumns,
          valueRows,
          plan.wrappedConflict,
          plan.wrappedUpdate,
          guards.combined,
          plan.managed,
        );

        const queryResult = (await session.query(upsertSql)) as DriverExecResult;
        const statementAffected = this.affectedCount(queryResult);
        this.warnIfUpsertSuppressed(entity, guards, plan, statementAffected, size);
        affected += statementAffected;
      }
      return affected;
    }, existingSession);
  }

  /**
   * The batch split by the columns each row states, in order of first
   * appearance. A statement names one column set, and a row that left a named
   * column out would bind NULL there: inserted, it would lose the column's
   * default, and on conflict it would overwrite the stored value, where
   * upsert() leaves both alone. Rows of one group state the same columns
   * (and `@ManyToOne` keys), so the first row stands for the group.
   */
  private groupByStatedColumns<T>(
    entity: ClazzType<T>,
    metadata: EntityScannerMetadata,
    items: Partial<T>[],
    seeded: Partial<T>[],
  ): { items: Partial<T>[]; seeded: Partial<T>[] }[] {
    const relations = this.resolver.resolveForeignKeyRelations(entity);
    const groups = new Map<string, { items: Partial<T>[]; seeded: Partial<T>[] }>();
    items.forEach((item, i) => {
      const row = seeded[i];
      const shape = [
        ...metadata.columns.map(
          (col: ColumnMetadata) =>
            `${this.statesUpsertValue(col, row) ? 1 : 0}${this.statesUpsertValue(col, item) ? 1 : 0}`,
        ),
        ...relations.flatMap((rel) =>
          fkParts(rel).map(({ part }) =>
            this.resolveFkValue(rel, fieldsOf(row), part) !== undefined ? "1" : "0",
          ),
        ),
      ].join("");
      let group = groups.get(shape);
      if (!group) {
        group = { items: [], seeded: [] };
        groups.set(shape, group);
      }
      group.items.push(item);
      group.seeded.push(row);
    });
    return [...groups.values()];
  }

}
