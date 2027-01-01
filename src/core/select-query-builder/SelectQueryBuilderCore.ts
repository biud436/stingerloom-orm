/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";
import {
  attachWhereValueTransform,
  attachedWhereValueTransform,
  aggregateFromStored,
  comparesByDay,
  lazyDayKeys,
} from "../WhereValueTransform";
import { lockDialectOf } from "../LockClause";
import type { EntityManager } from "../EntityManager";
import type { ClazzType } from "../../utils/types";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { buildPropertyToColumnMap as buildSharedPropertyToColumnMap } from "../PropertyColumnMap";
import type { JsonPathCondition } from "../expressions/JsonPathExpression";
import type { ConditionLike, ColumnResolver } from "../expressions/ConditionLike";
import { resolveConditionInput } from "../expressions/conditionInput";
import { withColumnNames } from "../expressions/bareColumnRef";
import { withDayColumns } from "../expressions/columnOperand";
import type {
  AggregateExpression,
  AggregateCondition,
} from "../expressions/AggregateExpression";
import type { LogicalCondition } from "../expressions/LogicalCondition";
import type { AliasedExpression } from "../expressions/AliasedExpression";
import type { InheritanceStrategy } from "../../decorators/Inheritance";
import type { RowShape } from "../SingleTableRows";
import type { ColumnMetadata } from "../../scanner/ColumnScanner";
import type { DialectExpression } from "../../dialects/DialectExpression";
import type { RelationMetadataResolver } from "../RelationMetadataResolver";
import type { EntityManagerInternals } from "../EntityManagerInternals";
import type { ColumnCondition } from "../query-builder/condition/ColumnCondition";
import type {
  RowValidator,
  ArrayValidator,
  WhereOperator,
} from "../query-builder/types";

/**
 * Type-safe column reference: entity property keys (string keys only).
 *
 * @internal
 */
export type ColumnOf<T> = keyof T & string;

/**
 * Entry in the alias registry: maps a table alias to its entity metadata.
 */
interface AliasEntry {
  entity: ClazzType<any>;
  tableName: string;
  propertyToColumnMap: Map<string, string>;
}

/**
 * Narrow, typed view of the `EntityManager` internals this builder reads.
 *
 * `EntityManager` keeps `resolver` and `_ctx` private on its public type, so
 * the builder narrows through {@link emInternals} — a
 * single sanctioned cast — instead of scattering `as any` at every access
 * site. Members mirror the real EntityManager, which always carries them;
 * the runtime guards at the call sites stay in place because query-builder
 * unit tests construct partial EM doubles that may omit any of these.
 */
interface EntityManagerInternalView {
  readonly resolver: RelationMetadataResolver;
  readonly _ctx: EntityManagerInternals;
  emitAfterLoad(
    entityClass: ClazzType<unknown>,
    entities: unknown,
  ): Promise<void>;
}

/**
 * The narrowing point for the EntityManager internals (see
 * {@link EntityManagerInternalView}). Read live on every call — never
 * cached — so test-time reassignment of `em.resolver` etc. is honored.
 *
 * @internal
 */
export function emInternals(em: EntityManager): EntityManagerInternalView {
  return em as unknown as EntityManagerInternalView;
}

/**
 * What the layers of `SelectQueryBuilder` share but a subclass of it must not
 * see. The layers are separate classes, so a `private` member of one is out
 * of reach of the others; a `protected` one would join the API subclasses
 * depend on (#226). Each builder's entry is created by its constructor and
 * is bound to that builder.
 *
 * @internal
 */
export interface SelectQueryBuilderInternals {
  /**
   * The resolver every string and expression of the builder renders
   * through. It also knows the aliases' column names, so a string slot
   * quotes a column whose name is not a plain identifier (`first-name`)
   * instead of emitting it as SQL.
   */
  readonly columnResolver: ColumnResolver;
  /** The builder's `toStoredOperand()`. */
  toStoredOperand(ref: string, value: any): any;
  /** The builder's `toStoredOperands()`. */
  toStoredOperands(ref: string, values: any): any;
  /** The builder's `aggregateFromStored()`. */
  aggregateFromStored(fn: string, ref: string, value: number): number;
  /**
   * A database column of `tableAlias`, qualified with the table that holds
   * it. Never takes `dbCol` for the property of another column, as
   * `qualifiedCol()` does.
   */
  databaseColumn(tableAlias: string, dbCol: string): string;
  /** The builder's `groupByKeys()`. */
  groupByKeys(): Sql[];
  /** TPT child: the names of the columns `tptSelectColumns` reads. */
  joinedChildColumns?: readonly string[];
  /**
   * STI / TPC polymorphic root: every column the hierarchy's rows occupy plus
   * the discriminator — what the root `alias.*` expands to when a joined
   * selection needs the root's columns kept apart from its own.
   */
  polymorphicRootColumns?: string[];
  /** TPC polymorphic root: drops the columns a row's own table lacks. */
  tpcRowPruner?: (rows: any[]) => any[];
  /**
   * SINGLE_TABLE: cuts a row to the columns of the class it is built as
   * (see `singleTableRowShape`). Undefined outside such a hierarchy.
   */
  stiRowShape?: RowShape;
  /**
   * DB columns of the queried alias the caller named in `select()` /
   * `addSelect()`. The SINGLE_TABLE row shape keeps them even where it would
   * cut them — the discriminator, a sibling subtype's column — since the
   * caller asked for them by name.
   */
  explicitColumns: Set<string>;
  /**
   * Aliases joined over a `@ManyToOne` / `@OneToOne` that keep the source
   * row: each matches at most one row, so it never multiplies the source's.
   */
  toOneAliases: Set<string>;
  /**
   * Aliases joined over the UNION ALL of a TABLE_PER_CLASS root. The tables
   * number their rows independently, so a row's key there is its primary key
   * together with the discriminator.
   */
  unionAliases: Set<string>;
  /**
   * Aliases whose columns an `*AndSelect` join put in the SELECT list. A
   * later select() replaces the list, so their columns are gone from it.
   */
  selectedJoins: Set<string>;
}

const builderInternals = new WeakMap<object, SelectQueryBuilderInternals>();

/**
 * The predicate that keeps `alias`, read from the table of a SINGLE_TABLE
 * hierarchy, to the rows of its child `entity`: the table holds every
 * sibling's rows too. Undefined for any other entity.
 *
 * @internal
 */
export function subtypePredicate(em: EntityManager, entity: ClazzType<any>, alias: string): Sql | undefined {
  const subtype = emInternals(em)._ctx?.getInheritanceResolver?.()?.getSingleTableChildDiscriminator(entity);
  return subtype
    ? Conditions.equals(`${em.wrap(alias)}.${em.wrap(subtype.columnName)}`, subtype.value)
    : undefined;
}

/** @internal The shared internals of `builder` (see {@link SelectQueryBuilderInternals}). */
export function internalState(builder: SelectQueryBuilderCore<any>): SelectQueryBuilderInternals {
  // Every builder runs the core constructor, which registers its entry.
  return builderInternals.get(builder)!;
}

/**
 * State, construction and the column and condition resolution every layer of
 * `SelectQueryBuilder` builds on.
 *
 * Not exported from the package: it exists so the builder's implementation
 * can be split across files. Subclasses extend `SelectQueryBuilder`, whose
 * public and protected members are unchanged by the split.
 *
 * @internal
 */
export abstract class SelectQueryBuilderCore<T> {
  protected readonly alias: string;
  protected readonly entity: ClazzType<T>;
  protected readonly em: EntityManager;

  protected selectColumns: string[] | "*" = "*";
  protected distinct = false;
  protected whereClauses: Sql[] = [];
  /**
   * ORDER BY entries. `column` is a string when the source was a
   * resolved column reference / pre-rendered identifier; it's a
   * parameterized {@link Sql} when the source was a
   * {@link ScalarExpression} carrying bound parameters (e.g.
   * `Expressions.dateTrunc(col, "week")`).
   */
  protected orderByClauses: Array<{
    column: string | Sql;
    direction: "ASC" | "DESC";
    /** Optional NULLS FIRST/LAST position (Postgres/SQLite native; emulated on MySQL). */
    nulls?: "FIRST" | "LAST";
    /** When true, `column` is a pre-rendered SQL fragment — bypass resolver. */
    isRaw?: boolean;
  }> = [];
  /**
   * GROUP BY entries. Stored as parameterized {@link Sql} so derived
   * expressions (e.g. `Expressions.dateTrunc(col, "week")`) keep their
   * bindings instead of being inlined as strings.
   */
  protected groupByCols: Sql[] = [];
  protected havingClauses: Sql[] = [];
  protected joinClauses: Array<{
    type: "LEFT" | "INNER" | "RIGHT";
    table: string;
    alias: string;
    condition: Sql;
    /**
     * Entity behind the joined table when known (entity-aware / relation
     * joins). Lets the render step scope the JOIN by tenant at execution
     * time. String-based joins stay undefined and unscoped by design.
     */
    joinedEntity?: ClazzType<any>;
    /**
     * Set by the relation joins (`leftJoinRelation*` / `innerJoinRelation*`),
     * whose ON clause the ORM owns. Only these get the joined entity's
     * soft-delete predicate at render time — an explicit `leftJoin(Entity,
     * alias, on)` keeps the ON clause the caller wrote, so an audit query
     * over soft-deleted rows stays expressible.
     */
    relationJoin?: boolean;
    /**
     * The derived table the JOIN reads in place of `table` when the joined
     * entity spans tables of a JOINED hierarchy (see
     * {@link hierarchyJoinSource}).
     */
    source?: Sql;
  }> = [];
  protected limitValue: number | [number, number] | undefined;
  protected offsetValue: number | undefined;
  protected lockClause: string | undefined;
  /** Per-builder query result cache request (see `SelectQueryBuilder.cache()`). */
  protected cacheOption:
    | boolean
    | number
    | { ttl?: number; tag?: string }
    | undefined;
  protected withDeletedFlag = false;
  protected withoutTenantScopeFlag = false;
  protected extraSegments: Sql[] = [];
  protected rowValidator: RowValidator<any> | undefined;
  protected arrayValidatorFn: ArrayValidator<any> | undefined;
  protected selectedPropertyKeys: string[] | null = null;
  /**
   * Deferred SELECT projections built from {@link AliasedExpression}s /
   * {@link AggregateExpression}s via `select([...])`.
   *
   * Stored unresolved and rendered at build time (see
   * {@link renderAliasedProjections}) rather than eagerly at `select()` call
   * time. Deferral lets a projection reference a JOIN alias that is
   * registered *after* the `select()` call — e.g. a nested-set self-join
   * where `select([parent.name.as(...)])` precedes
   * `innerJoin(Category, "parent", ...)`. Eager resolution left such columns
   * unqualified (`parent.name` instead of `parent.CTGR_NM`).
   *
   * When non-null, this takes precedence over both {@link selectColumns} and
   * {@link selectExpressions} in the build path — the SELECT segment is
   * emitted via `RawQueryBuilder.selectFragments()` so bound values (e.g.
   * JSON path literals on MySQL) are preserved through execution.
   */
  protected aliasedProjections:
    | Array<AliasedExpression | AggregateExpression>
    | null = null;
  protected indexHints: Array<{
    type: "USE" | "FORCE" | "IGNORE";
    indexName: string;
  }> = [];
  protected pgHints: string[] = [];

  /** Maps TypeScript property names to DB column names (NamingStrategy). */
  protected propertyToColumnMap?: Map<string, string>;

  /** Dialect-specific SQL expression generator (ILIKE, full-text search, etc.). */
  protected dialectExpression?: DialectExpression;

  /**
   * Registry mapping table aliases to their entity metadata.
   * Enables cross-entity column resolution: `"u.firstName"` → `"u"."first_name"`.
   */
  protected aliasRegistry: Map<string, AliasEntry> = new Map();

  /**
   * Parameterized SQL expressions for the SELECT clause.
   * Unlike `selectColumns` (string[]), these preserve `sql-template-tag` parameter bindings.
   * Used by `addSelectSubquery()` and `withCount()` for scalar subqueries in SELECT.
   */
  protected selectExpressions: Sql[] = [];

  /**
   * #370: joined-entity selections registered by the *AndSelect methods.
   * Each entry drives result nesting in getMany()/getOne(): the row segment
   * whose keys carry the `${alias}_` prefix hydrates into `property` on the
   * entity bound to `sourceAlias`. `property` is null when the join target
   * could not be matched to a relation (plain entity joins without a
   * corresponding @ManyToOne/@OneToOne/@OneToMany) — those columns are
   * stripped from the root entity but stay available via getRawMany().
   */
  protected joinedSelections: Array<{
    alias: string;
    sourceAlias: string;
    property: string | null;
    kind: "many-to-one" | "one-to-one" | "one-to-many";
    entity: ClazzType<any>;
  }> = [];

  /** #370: true once the root `alias.*` has been expanded to `alias_col`-aliased columns. */
  protected rootSelectExpanded = false;

  // ── Inheritance state ──────────────────────────────────
  protected inheritanceStrategy: InheritanceStrategy | null = null;
  protected isInheritanceChild = false;
  protected isPolymorphicQuery = false;
  protected discriminatorColumnName?: string;
  protected discriminatorMap?: Map<string, ClazzType<any>>;

  /** TPT child: route parent-only columns to parent table alias. */
  protected tptParentInfo?: {
    alias: string;
    tableName: string;
    parentOnlyColumns: Set<string>;
  };
  /** TPT child: explicit SELECT list (child cols + parent cols from different tables). */
  protected tptSelectColumns?: string[];

  /** TPT polymorphic: discriminator value → child table name (for result prefix stripping). */
  protected tptChildPrefixMap?: Map<string, string>;

  /**
   * TPT polymorphic: qualifies a column with the table that holds it — a
   * subclass table (LEFT JOINed under its own name) for a column only
   * subclasses hold, the queried alias otherwise.
   */
  protected tptRootColumn?: (dbCol: string) => string;
  /** TPT polymorphic: extra SELECT expressions for child own columns (prefixed). */
  protected tptPolymorphicSelectColumns?: string[];

  /** TPC polymorphic: UNION ALL subquery for FROM clause. */
  protected tpcFromSql?: Sql;

  constructor(entity: ClazzType<T>, alias: string, em: EntityManager) {
    this.entity = entity;
    this.alias = alias;
    this.em = em;
    builderInternals.set(this, {
      columnResolver: withDayColumns(
        withColumnNames(
          (ref) => this.resolveColumn(ref),
          (ref) => this.namesColumn(ref),
        ),
        (ref) => this.comparesByDay(ref),
      ),
      toStoredOperand: (ref, value) => this.toStoredOperand(ref, value),
      toStoredOperands: (ref, values) => this.toStoredOperands(ref, values),
      aggregateFromStored: (fn, ref, value) => this.aggregateFromStored(fn, ref, value),
      databaseColumn: (tableAlias, dbCol) =>
        tableAlias === this.alias
          ? this.mainColumn(dbCol)
          : `${this.em.wrap(tableAlias)}.${this.em.wrap(dbCol)}`,
      groupByKeys: () => this.groupByKeys(),
      explicitColumns: new Set(),
      toOneAliases: new Set(),
      unionAliases: new Set(),
      selectedJoins: new Set(),
    });
  }

  /** Set the property-to-column mapping for NamingStrategy support. */
  setPropertyToColumnMap(map: Map<string, string>): this {
    this.propertyToColumnMap = map;
    // Also register main entity in alias registry
    const resolver = emInternals(this.em).resolver;
    if (resolver) {
      const metadata = resolver.resolveEntityMetadata(this.entity);
      if (metadata) {
        this.aliasRegistry.set(this.alias, {
          entity: this.entity,
          tableName: metadata.name,
          propertyToColumnMap: map,
        });
      }
    }
    return this;
  }

  /** Set the dialect expression strategy for operator translation. */
  setDialectExpression(expr: DialectExpression): this {
    this.dialectExpression = expr;
    return this;
  }

  /** Qualify a column with the main alias: `"u"."name"` */
  protected col(column: string): string {
    return this.mainColumn(this.propertyToColumnMap?.get(column) ?? column);
  }

  /** `dbCol` of the main alias, qualified with the table that holds it. */
  private mainColumn(dbCol: string): string {
    // TPT child: route parent-only columns to parent table alias
    if (this.tptParentInfo?.parentOnlyColumns.has(dbCol)) {
      return `${this.em.wrap(this.tptParentInfo.alias)}.${this.em.wrap(dbCol)}`;
    }
    if (this.tptRootColumn) return this.tptRootColumn(dbCol);
    return `${this.em.wrap(this.alias)}.${this.em.wrap(dbCol)}`;
  }

  /**
   * The GROUP BY keys. A JOINED child grouped by its whole key is grouped by
   * the root's key too, and a root by the key of each subclass table. The
   * JOIN matches one row by that key, so the groups are the same, but
   * PostgreSQL takes the key of each table to decide only that table's
   * columns.
   */
  private groupByKeys(): Sql[] {
    const joined = this.tptParentInfo ? [this.tptParentInfo.alias] : [...(this.tptChildPrefixMap?.values() ?? [])];
    if (joined.length === 0 || this.groupByCols.length === 0) return this.groupByCols;
    const key = (emInternals(this.em).resolver?.resolveEntityMetadata(this.entity)?.columns ?? [])
      .filter((column) => column.options?.primary)
      .map((column) => column.name);
    const grouped = new Set(this.groupByCols.map((column) => column.sql));
    if (!key.every((name) => grouped.has(this.mainColumn(name)))) return this.groupByCols;
    const joinedKeys = joined.flatMap((alias) =>
      key.map((name) => sql`${raw(`${this.em.wrap(alias)}.${this.em.wrap(name)}`)}`),
    );
    return [...this.groupByCols, ...joinedKeys];
  }

  /** Qualify a column for a different alias, resolving property names via alias registry. */
  protected qualifiedCol(tableAlias: string, column: string): string {
    // The queried alias routes a column to the table of the hierarchy that
    // holds it, as an unqualified reference does.
    if (tableAlias === this.alias) return this.col(column);
    const entry = this.aliasRegistry.get(tableAlias);
    if (entry) {
      const dbCol = entry.propertyToColumnMap.get(column) ?? column;
      return `${this.em.wrap(tableAlias)}.${this.em.wrap(dbCol)}`;
    }
    return `${this.em.wrap(tableAlias)}.${this.em.wrap(column)}`;
  }

  /**
   * Resolve a column reference that may use `"alias.property"` notation.
   *
   * - `"u.firstName"` → splits on dot, looks up alias `"u"` in registry,
   *   maps property `"firstName"` → DB column `"first_name"` → `"u"."first_name"`
   * - `"firstName"` → no dot, delegates to `col()` (main entity)
   */
  protected resolveColumn(ref: string): string {
    const dotIndex = ref.indexOf(".");
    if (dotIndex > 0) {
      const alias = ref.substring(0, dotIndex);
      const property = ref.substring(dotIndex + 1);
      return this.qualifiedCol(alias, property);
    }
    return this.col(ref);
  }

  /**
   * Whether `ref` is exactly a property key or DB column name of the queried
   * alias, or `alias.name` for a registered alias. Only the string slots ask:
   * a name that is not a plain identifier is a column when it is one of
   * these, and SQL otherwise.
   */
  private namesColumn(ref: string): boolean {
    const dotIndex = ref.indexOf(".");
    if (dotIndex > 0) {
      const entry = this.aliasRegistry.get(ref.substring(0, dotIndex));
      return (
        entry !== undefined &&
        mapNamesColumn(entry.propertyToColumnMap, ref.substring(dotIndex + 1))
      );
    }
    return (
      mapNamesColumn(this.propertyToColumnMap, ref) ||
      (this.tptParentInfo?.parentOnlyColumns.has(ref) ?? false)
    );
  }

  /**
   * Build a property-to-column map from entity metadata.
   * Delegates to the shared {@link buildSharedPropertyToColumnMap} helper
   * (also backing EntityManager and SchemaGenerator), kept as a protected
   * method so subclass query builders retain their extension point.
   *
   * Folds in `@ManyToOne`/`@OneToOne` FK backing-property mappings
   * (e.g. `workspaceId` → `workspace_id`) when the metadata carries an
   * entity reference, so `qAlias(Entity).fkProp` resolves correctly.
   */
  protected buildPropertyToColumnMapFromMetadata(
    metadata: { target?: ClazzType<any>; columns: ColumnMetadata[] },
  ): Map<string, string> {
    const map = buildSharedPropertyToColumnMap(
      metadata,
      emInternals(this.em).resolver,
    );
    const ctx = emInternals(this.em)._ctx;
    const { resolver } = emInternals(this.em);
    const { target } = metadata;
    // More names than columns: join columns that no @Column declares.
    const undeclared = target && resolver && map.size > metadata.columns.length;
    attachWhereValueTransform(
      map,
      metadata.columns,
      ctx && lockDialectOf(ctx),
      undeclared ? lazyDayKeys(() => resolver.dayKeys(target)) : undefined,
    );
    return map;
  }

  protected resolveTableName(): string {
    const resolver = emInternals(this.em).resolver;
    if (!resolver) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `EntityManager not connected. Cannot resolve table name for ${this.entity.name}.`,
      );
    }
    const metadata = resolver.resolveEntityMetadata(this.entity);
    if (!metadata) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Entity metadata not found for ${this.entity.name}. Did you register the entity?`,
      );
    }
    return metadata.name;
  }

  /**
   * Append the `tenant_id = <current>` predicate to a WHERE-clause accumulator
   * under the `"tenant_column"` strategy. No-op when:
   *   - strategy is not `"tenant_column"`
   *   - the entity is `@NonTenantEntity()`
   *   - the current context is unscoped (`MetadataContext.runUnscoped`)
   *   - this builder has opted out via `withoutTenantScope()`
   */
  protected appendTenantPredicate(
    whereAccumulator: Sql[],
    entity: ClazzType<any>,
    alias: string,
  ): void {
    if (this.withoutTenantScopeFlag) return;
    const internals = emInternals(this.em)._ctx;
    if (!internals?.buildTenantWhereClause) return;
    const predicate = internals.buildTenantWhereClause(entity, alias);
    if (predicate) whereAccumulator.push(predicate);
  }

  /**
   * Append `alias.deleted_at IS NULL` for an entity carrying `@DeletedAt`,
   * unless this builder runs `withDeleted()`. The alias must be registered
   * on this builder so the column name resolves through its property map.
   */
  protected appendSoftDeletePredicate(
    whereAccumulator: Sql[],
    entity: ClazzType<any>,
    alias: string,
  ): void {
    if (this.withDeletedFlag) return;
    const deletedAtColumn = emInternals(this.em).resolver?.getDeletedAtColumn(entity);
    if (!deletedAtColumn) return;
    whereAccumulator.push(Conditions.isNull(this.qualifiedCol(alias, deletedAtColumn)));
  }

  protected resolveCondition(
    columnOrCondition:
      | string
      | Sql
      | ColumnCondition
      | JsonPathCondition
      | AggregateCondition
      | LogicalCondition
      | ConditionLike,
    operatorOrValue?: any,
    value?: any,
  ): Sql {
    // All QueryDSL conditions share the ConditionLike contract: column
    // refs are deferred, so resolve them through the builder's registry
    // and thread the dialect through for JSON / case-insensitive ops.
    // Overload 1: a raw Sql condition. Anything else that is not a column
    // name (undefined, a number, a Date, ...) is not a condition and is
    // refused rather than spliced into the statement.
    if (typeof columnOrCondition !== "string") {
      return resolveConditionInput(
        columnOrCondition,
        "SelectQueryBuilder where()/andWhere()/orWhere()",
        internalState(this).columnResolver,
        this.dialectExpression,
      );
    }

    const column = columnOrCondition;
    const qualified = this.resolveColumn(column);

    // Overload 2: where("name", "Alice") — 2 args, equals
    if (value === undefined) {
      const val = operatorOrValue;
      if (val === null) {
        return Conditions.isNull(qualified);
      }
      if (val instanceof Object && "sql" in val) {
        // Sql object passed as value
        return sql`${raw(qualified)} = ${val}`;
      }
      if (Array.isArray(val)) {
        return Conditions.in(qualified, this.toStoredOperands(column, val));
      }
      return Conditions.equals(qualified, this.toStoredOperand(column, val));
    }

    // Overload 3: where("age", ">=", 18) — 3 args, operator
    const operator = operatorOrValue as string;
    const stored = (v: any) => this.toStoredOperand(column, v);
    const normalizedOp = operator.trim().toUpperCase() as WhereOperator;

    switch (normalizedOp) {
      case "=":
        // `col = NULL` is always UNKNOWN; rewrite to IS NULL so the explicit
        // operator form matches the two-arg `where(col, null)` shorthand.
        if (value === null) return Conditions.isNull(qualified);
        return Conditions.equals(qualified, stored(value));
      case "!=":
      case "<>":
        if (value === null) return Conditions.isNotNull(qualified);
        return Conditions.notEquals(qualified, stored(value));
      case ">":
        return Conditions.gt(qualified, stored(value));
      case ">=":
        return Conditions.gte(qualified, stored(value));
      case "<":
        return Conditions.lt(qualified, stored(value));
      case "<=":
        return Conditions.lte(qualified, stored(value));
      case "LIKE":
        return Conditions.like(qualified, value);
      case "NOT LIKE":
        return Conditions.notLike(qualified, value);
      case "ILIKE":
        if (this.dialectExpression) {
          return this.dialectExpression.ilike(qualified, value);
        }
        return sql`${raw(qualified)} ILIKE ${value}`;
      case "IN":
        return Conditions.in(
          qualified,
          (Array.isArray(value) ? value : [value]).map(stored),
        );
      case "NOT IN":
        return Conditions.notIn(
          qualified,
          (Array.isArray(value) ? value : [value]).map(stored),
        );
      case "IS NULL":
        return Conditions.isNull(qualified);
      case "IS NOT NULL":
        return Conditions.isNotNull(qualified);
      case "BETWEEN":
        if (Array.isArray(value) && value.length === 2) {
          return Conditions.between(
            qualified,
            stored(value[0]),
            stored(value[1]),
          );
        }
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `BETWEEN operator requires an array of [min, max]. Got: ${typeof value}`,
        );
      default:
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `Unsupported operator: "${operator}". Use =, !=, <>, <, >, <=, >=, LIKE, IN, NOT IN, IS NULL, IS NOT NULL, BETWEEN.`,
        );
    }
  }

  /**
   * Maps the operand of a string-column where (`where("u.price", ">", 12)`)
   * through the column's `transformer.to`, so it is compared in the stored
   * representation. `null` and raw `sql` operands are left as written.
   */
  private comparesByDay(ref: string): boolean {
    const dot = ref.indexOf(".");
    return dot > 0
      ? comparesByDay(this.aliasRegistry.get(ref.substring(0, dot))?.propertyToColumnMap, ref.substring(dot + 1))
      : comparesByDay(this.propertyToColumnMap, ref);
  }

  private toStoredOperand(ref: string, value: any): any {
    if (
      value === null ||
      value === undefined ||
      (typeof value === "object" && "sql" in value)
    ) {
      return value;
    }
    const dot = ref.indexOf(".");
    const map =
      dot > 0
        ? this.aliasRegistry.get(ref.substring(0, dot))?.propertyToColumnMap
        : this.propertyToColumnMap;
    const transform = attachedWhereValueTransform(map);
    return transform
      ? transform(dot > 0 ? ref.substring(dot + 1) : ref, value)
      : value;
  }

  private aggregateFromStored(fn: string, ref: string, value: number): number {
    const dot = ref.indexOf(".");
    const map =
      dot > 0
        ? this.aliasRegistry.get(ref.substring(0, dot))?.propertyToColumnMap
        : this.propertyToColumnMap;
    return aggregateFromStored(
      map,
      fn,
      dot > 0 ? ref.substring(dot + 1) : ref,
      value,
    );
  }

  private toStoredOperands(ref: string, values: any): any {
    return Array.isArray(values)
      ? values.map((v) => this.toStoredOperand(ref, v))
      : values;
  }
}

/** Whether `name` is a property key or a DB column name in `map`. */
function mapNamesColumn(map: Map<string, string> | undefined, name: string): boolean {
  if (!map) return false;
  if (map.has(name)) return true;
  for (const column of map.values()) {
    if (column === name) return true;
  }
  return false;
}
