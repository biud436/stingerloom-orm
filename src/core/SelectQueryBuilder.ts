/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join, type RawValue } from "../utils/sqlTag";
import { Conditions } from "./Conditions";
import { resolveWhereClause, type WhereResolverOptions } from "./WhereResolver";
import { attachedWhereValueTransform } from "./WhereValueTransform";
import type { WhereClause } from "../dialects/FindOption";
import { LockMode } from "../dialects/FindOption";
import { ClazzType } from "../utils/types";
import { RawQueryBuilder } from "./RawQueryBuilder";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import {
  JsonPathCondition,
} from "./expressions/JsonPathExpression";
import {
  type ConditionLike,
  type ColumnResolver,
} from "./expressions/ConditionLike";
import { resolveConditionInput } from "./expressions/conditionInput";
import { columnOperand } from "./expressions/columnOperand";
import { OrderExpression, isOrderExpression } from "./expressions/OrderExpression";
import { resolveColumnOrExpression } from "./expressions/bareColumnRef";
import {
  AggregateExpression,
  AggregateCondition,
  isAggregateExpression,
} from "./expressions/AggregateExpression";
import {
  LogicalCondition,
} from "./expressions/LogicalCondition";
import {
  AliasedExpression,
  isAliasedExpression,
} from "./expressions/AliasedExpression";
import { ScalarExpression, isScalarExpression } from "./expressions/ScalarExpression";
import {
  getExpressionContext,
  type SelectExpressionContext,
} from "./expressions/ComputedColumnExpression";
import { InvalidQueryError } from "../errors/InvalidQueryError";
import { JoinOnBuilder } from "./query-builder/join/JoinOnBuilder";
import {
  alias,
  isEntityRef,
  type EntityRef,
} from "./query-builder/alias/EntityRef";
import { ColumnCondition } from "./query-builder/condition/ColumnCondition";
import { ColumnExpression } from "./query-builder/expression/ColumnExpression";
import {
  qAlias,
  __clearQAliasCache,
  type QEntity,
  type QEntityDynamicAccess,
} from "./query-builder/alias/qAlias";
import { WhereGroupBuilder } from "./query-builder/where-group/WhereGroupBuilder";
import { lockClause, lockDialectOf } from "./LockClause";
import { resolveUndefinedOperatorValue } from "./query-builder/whereArguments";
import {
  emInternals,
  internalState,
  type ColumnOf,
} from "./select-query-builder/SelectQueryBuilderCore";
import { SelectQueryBuilderExecution } from "./select-query-builder/SelectQueryBuilderExecution";
import { registerSelectQueryBuilder } from "./select-query-builder/builderFactory";
import type { BuilderRow, NamedColumn, ProjectionRow } from "./select-query-builder/ProjectionRow";
import type {
  RowValidator,
  ArrayValidator,
  WhereOperator,
} from "./query-builder/types";

export { JoinOnBuilder };

/**
 * #372: resolver handed to correlated-subquery factories. Maps an outer
 * `"alias.property"` reference to its escaped identifier as a `Sql`
 * fragment (e.g. `outer("node.lft")` → `` `node`.`LFT_NO` ``), so a
 * subquery can reference the outer row through the typed surface.
 */
export type OuterRefResolver = (ref: string) => Sql;

/**
 * A subquery argument: either a pre-built builder, or a factory receiving
 * an {@link OuterRefResolver} for correlated subqueries (#372).
 */
export type SubqueryInput =
  | SelectQueryBuilder<any, any>
  | ((outer: OuterRefResolver) => SelectQueryBuilder<any, any>);

export { alias, isEntityRef, type EntityRef };

// ── QueryDSL-style expressions ────────────────────────────

export { ColumnCondition };

export { ColumnExpression };

export { qAlias, __clearQAliasCache };
export type { QEntity, QEntityDynamicAccess };

export { WhereGroupBuilder };
export type { RowValidator, ArrayValidator, WhereOperator };



/**
 * Type-safe order-by specification.
 */
type OrderBySpec<T> = {
  [K in ColumnOf<T>]?: "ASC" | "DESC";
};


/**
 * A type-safe, fluent query builder derived from a repository entity type.
 *
 * Created via `repository.createQueryBuilder("alias")` or
 * `em.createQueryBuilder(Entity, "alias")`.
 *
 * **Type-safe projections:** When you call `select(["id", "name"])`, the
 * return type of `getMany()` narrows from `T[]` to `Pick<T, "id" | "name">[]`.
 * Accessing unselected columns becomes a compile-time error.
 *
 * @template T       The full entity type — used for column references in where/orderBy.
 * @template TResult The projected result type — defaults to `T` (all columns).
 *                   Changes when `select()` is called with specific columns.
 *
 * @example
 * ```ts
 * const users = await repo
 *   .createQueryBuilder("u")
 *   .select(["id", "name"])      // TResult = Pick<User, "id" | "name">
 *   .where("status", "active")   // still references full User columns
 *   .getMany();                  // Promise<Pick<User, "id" | "name">[]>
 *
 * users[0].id;    // ✓ OK
 * users[0].name;  // ✓ OK
 * users[0].email; // ✗ Compile error — "email" not in Pick<User, "id" | "name">
 * ```
 */
export class SelectQueryBuilder<
  T,
  TResult = T,
  TRaw = Record<string, unknown>,
> extends SelectQueryBuilderExecution<T, TResult, TRaw> {
  // ── Helpers ──────────────────────────────────────────────

  /**
   * @internal Build the {@link WhereResolverOptions} used to translate a
   * Prisma-style {@link WhereClause} object into qualified SQL conditions —
   * the same resolver `EntityManager.find()` uses. Columns are qualified
   * with the builder's main alias (so `{ status: "active" }` becomes
   * `"u"."status" = ?`), property names map through the NamingStrategy via
   * `col()`, and the dialect / dialect-expression strategy are threaded so
   * `ilike` / `search` operators render correctly.
   */
  private whereClauseResolverOptions(): WhereResolverOptions {
    const ctx = emInternals(this.em)._ctx;
    const dialect: "mysql" | "postgres" | "sqlite" = ctx?.isMySqlFamily?.()
      ? "mysql"
      : ctx?.isSqlite?.()
        ? "sqlite"
        : "postgres";
    return {
      wrapColumn: (name: string) => this.em.wrap(name),
      qualified: true,
      // col() handles property→column mapping, main-alias qualification,
      // and TPT parent-column routing in one step.
      qualifyColumn: (dbColumnName: string) => this.col(dbColumnName),
      dialect,
      dialectExpression: this.dialectExpression,
      transformValue: attachedWhereValueTransform(this.propertyToColumnMap),
    };
  }

  /**
   * @internal Runtime guard: is `value` a plain `WhereClause` object (or
   * array of them) rather than a `Sql`, a QueryDSL condition/expression,
   * an `EntityRef`, or a subquery builder? Used by `where()`/`andWhere()`/
   * `orWhere()` to route the filter-object overload without colliding with
   * the existing condition overloads.
   */
  private isPlainWhereClause(
    value: unknown,
  ): value is WhereClause<T> | WhereClause<T>[] {
    if (value === null || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      // OR-group form: only treat as a where-clause array when every
      // element is itself a plain object (not e.g. a list of Sql fragments).
      return value.every(
        (el) =>
          el !== null && typeof el === "object" && this.isPlainWhereClause(el),
      );
    }
    // Built-in value objects have no filter keys — read as a where clause
    // they would be an empty one, i.e. no filter at all.
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof Promise ||
      ArrayBuffer.isView(value)
    ) {
      return false;
    }
    const o = value as Record<string, unknown>;
    if ("sql" in o && "values" in o) return false; // Sql
    if (
      o.__isCondition ||
      o.__isColumnExpression ||
      o.__isScalarExpression ||
      o.__isAggregateExpression
    ) {
      return false; // QueryDSL condition / expression
    }
    if (typeof o._alias === "string" && typeof o._entity === "function") {
      return false; // EntityRef / QEntity proxy
    }
    if (typeof (o as { toSql?: unknown }).toSql === "function") {
      return false; // subquery-like builder
    }
    return true;
  }

  /**
   * Characters that cannot appear in a column reference accepted by the
   * string overloads (`"firstName"` / `"u.firstName"`): whitespace,
   * comparison operators, parentheses, quotes, and parameter markers.
   */
  private static readonly SQL_FRAGMENT_CHARS = /[\s=<>!()'"`;,?:]/;

  /**
   * Fail fast when a string argument to `where()`/`andWhere()`/`orWhere()`
   * is a raw SQL fragment (`"u.id = :id"`) rather than a column reference.
   * The string overloads would otherwise identifier-quote the whole
   * fragment (`"u"."id = :id" = ?`) with a dangling bind, and the failure
   * only surfaces as a cryptic driver error at execution time.
   */
  private assertColumnRefString(ref: string, method: string): void {
    if (!SelectQueryBuilder.SQL_FRAGMENT_CHARS.test(ref)) return;
    throw new InvalidQueryError(
      `${method}() received a raw SQL string ("${ref}") — string arguments must be a plain column reference such as "firstName" or "u.firstName".`,
      "For raw SQL use a parameterized template: where(sql`u.id = ${value}`) — or a Conditions helper (Conditions.like(...)), rawExpr(), the filter-object form (where({ name: value })), or the column/value overloads (where(\"u.name\", value) / where(\"age\", \">=\", 18)).",
    );
  }

  /**
   * @internal Resolve a `WhereClause` object/array into a single combined
   * `Sql` condition (keys AND-ed; array elements OR-ed), or `null` when the
   * clause is empty (`{}` / `[]`) so callers can skip pushing a no-op.
   */
  private whereClauseToSql(
    clause: WhereClause<T> | WhereClause<T>[],
  ): Sql | null {
    const resolved = resolveWhereClause<T>(
      clause,
      this.whereClauseResolverOptions(),
    );
    if (resolved.length === 0) return null;
    return resolved.length === 1 ? resolved[0] : Conditions.and(resolved);
  }

  // ── SELECT ───────────────────────────────────────────────

  /**
   * Select specific columns. Receives `keyof T` auto-completion.
   *
   * When specific columns are provided, the result type narrows to
   * `Pick<T, K>` — accessing unselected columns becomes a compile error.
   *
   * @example
   * ```ts
   * qb.select(["id", "name"])   // result type: Pick<User, "id" | "name">
   * qb.select("*")              // result type: T (all columns)
   * ```
   */
  select<K extends ColumnOf<T>>(
    columns: K[],
  ): SelectQueryBuilder<T, Pick<T, K>>;
  select(columns: "*"): SelectQueryBuilder<T, T>;
  /**
   * Seed the SELECT clause with one or more {@link AggregateExpression}s
   * and {@link AliasedExpression}s: aggregates, and columns or JSON-path
   * extractions tagged with a result alias via `.as("name")`. A list mixing
   * both is rendered as a parameterized SELECT fragment so JSON path
   * literals survive execution.
   *
   * Result keying: each column is exposed under its alias, either the one
   * passed to `.as("name")` or, for an aggregate without one, the
   * deterministic default from `AggregateExpression.getAlias()` (e.g.
   * `agg_count_id`).
   *
   * The result type of `getMany()`, `getPartialMany()` and `getRawMany()`
   * has one key per literal alias. `COUNT` is typed `number | string`,
   * `SUM` / `AVG` `number | string | null`, and other expressions
   * `unknown`: drivers return a `BIGINT` or `DECIMAL` as a string, and
   * nothing is converted. When an alias is not a literal, or an aggregate
   * has none, the row also accepts any other key as `unknown`.
   *
   * @example
   * ```ts
   * const rows = await qb
   *   .select([o.id.count().as("total"), o.amount.sumIf(refunded).as("refunds")])
   *   .getRawMany();
   * // rows: { total: number | string; refunds: number | string | null }[]
   * ```
   */
  select<P extends AggregateExpression<any, any> | AliasedExpression<any, any>>(
    projection: P,
  ): SelectQueryBuilder<T, ProjectionRow<P>, ProjectionRow<P>>;
  select<P extends AggregateExpression<any, any> | AliasedExpression<any, any>>(
    projections: P[],
  ): SelectQueryBuilder<T, ProjectionRow<P>, ProjectionRow<P>>;
  select<K extends ColumnOf<T>>(
    columns:
      | K[]
      | "*"
      | AggregateExpression<any, any>
      | AliasedExpression<any, any>
      | Array<AliasedExpression<any, any> | AggregateExpression<any, any>>,
  ): SelectQueryBuilder<T, any, any> {
    if (isAliasedExpression(columns)) {
      return this.selectAliased([columns]);
    }
    if (isAggregateExpression(columns)) {
      // Aggregates that carry bound parameters — a custom argument renderer
      // (`AVG(scalarExpr)`) or a `FILTER (WHERE …)` predicate — must travel
      // through the parameterized path so those values survive.
      if (this.aggregateNeedsParamPath(columns as AggregateExpression)) {
        return this.selectAliased([columns]);
      }
      return this.selectAggregates([columns]);
    }
    if (Array.isArray(columns) && columns.length > 0) {
      const first = columns[0];
      if (isAliasedExpression(first) || isAggregateExpression(first)) {
        // Any aliased entry — or any aggregate with a parameterized arg
        // renderer — forces the parameterized-fragment path so bindings
        // survive; a homogeneous list of plain column aggregates keeps
        // the cheaper string path.
        const needsParamPath = (columns as unknown[]).some(
          (c) =>
            isAliasedExpression(c) ||
            (isAggregateExpression(c) &&
              this.aggregateNeedsParamPath(c as AggregateExpression)),
        );
        if (needsParamPath) {
          return this.selectAliased(
            columns as Array<AliasedExpression | AggregateExpression>,
          );
        }
        return this.selectAggregates(columns as AggregateExpression[]);
      }
    }
    internalState(this).explicitColumns = new Set();
    this.dropExpandedColumns();
    if (columns === "*") {
      this.selectColumns = "*";
      this.selectedPropertyKeys = null;
      this.aliasedProjections = null;
    } else {
      this.selectColumns = (columns as string[]).map((c) => this.col(c));
      this.selectedPropertyKeys = columns as string[];
      this.aliasedProjections = null;
      for (const column of columns as string[]) this.noteExplicitColumn(column);
    }
    return this as any;
  }

  /**
   * @internal True when an aggregate must travel through the parameterized
   * SELECT path instead of the cheap stringified one.
   *
   * The stringified path drops bound values and the dialect, which is fine
   * for a plain `COUNT(col)` but not for an aggregate that embeds parameters:
   * a custom argument renderer (`AVG(scalarExpr)`) or a `FILTER (WHERE …)`
   * predicate. Both carry bindings that the string path would silently lose.
   */
  private aggregateNeedsParamPath(agg: AggregateExpression): boolean {
    return agg.argRenderer !== undefined || agg.filterCondition !== undefined;
  }

  /**
   * @internal Replace the SELECT clause with aggregate-only projections.
   *
   * Aggregates render as pure raw SQL (func name + qualified column, no
   * bound parameters), so it's safe to stringify them and funnel through
   * `selectColumns` — the same path as plain columns. Keeping them there
   * avoids the `selectExpressions` merge machinery which requires a
   * non-empty column list to attach to. Aggregates that carry bindings
   * (see {@link aggregateNeedsParamPath}) are routed elsewhere before
   * reaching here.
   */
  private selectAggregates(aggregates: AggregateExpression[]): this {
    const fragments: string[] = [];
    for (const agg of aggregates) {
      const resolvedAlias = agg.alias ?? agg.getAlias();
      const fn = agg.renderFunction(
        internalState(this).columnResolver,
        this.dialectExpression,
      );
      fragments.push(`${fn.sql} AS ${this.em.wrap(resolvedAlias)}`);
    }
    this.dropExpandedColumns();
    this.selectColumns = fragments;
    this.selectedPropertyKeys = null;
    this.aliasedProjections = null;
    return this;
  }

  /**
   * @internal Record a parameterized alias projection for deferred rendering.
   *
   * Used when the projection contains an {@link AliasedExpression} —
   * JSON path extractions encode path literals as bound parameters, so the
   * list is rendered as a `Sql[]` (preserving those values) at build time and
   * handed to {@link RawQueryBuilder.selectFragments}. Aggregates mixed in are
   * rendered alongside so callers can freely combine `count().as()` with
   * `col.as()`.
   *
   * Projections are stored unresolved and resolved in
   * `renderAliasedProjections()` at build time — see
   * {@link aliasedProjections} for why deferral matters (forward references
   * to JOIN aliases registered after this call).
   */
  private selectAliased(
    projections: Array<AliasedExpression | AggregateExpression>,
  ): this {
    this.dropExpandedColumns();
    this.aliasedProjections = projections;
    this.selectColumns = "*";
    this.selectedPropertyKeys = null;
    return this;
  }

  /**
   * Add additional select expressions (raw SQL fragments or aggregates).
   *
   * @example
   * ```ts
   * qb.addSelect(Conditions.count("*"), "total")
   * ```
   */
  /**
   * Select columns using alias-prefixed property names for cross-entity queries.
   *
   * Unlike `select()`, this method accepts `"alias.property"` notation and
   * does not perform TypeScript type narrowing.
   *
   * Each entry follows the builder's string rule (see
   * {@link resolveStringEntry}): a bare `prop` / `alias.prop` is resolved
   * through the alias registry, anything carrying SQL syntax (`COUNT(*)`,
   * `MAX(p.views)`) is emitted verbatim.
   *
   * @example
   * ```ts
   * qb.leftJoin(User, "u", (j) => j.on("p.userId", "=", "u.id"))
   *   .selectRaw(["p.title", "u.firstName"])
   * ```
   */
  selectRaw(columns: string[]): this {
    this.dropExpandedColumns();
    this.selectColumns = columns.map((c) =>
      this.resolveStringEntry(c, "selectRaw"),
    );
    this.selectedPropertyKeys = null;
    return this;
  }

  /**
   * Records that the SELECT list is replaced: the columns an `*AndSelect`
   * join put in it, the root's and its own, are no longer there.
   */
  private dropExpandedColumns(): void {
    this.rootSelectExpanded = false;
    internalState(this).selectedJoins = new Set();
  }

  /**
   * @internal The single string rule shared by `selectRaw()`,
   * `addSelect()`, `groupBy()` and `addOrderBy()` — a bare column
   * reference, or exactly one of an alias's column names, is
   * alias-resolved; an expression passes through verbatim.
   * See {@link resolveColumnOrExpression} for the exact contract and the
   * raw-SQL caveat.
   */
  private resolveStringEntry(token: string, clause: string): string {
    return resolveColumnOrExpression(token, internalState(this).columnResolver, clause);
  }

  /**
   * Append an aggregate or an aliased expression to the SELECT list. Its
   * alias becomes a key of the result type, typed as in {@link select}.
   */
  addSelect<P extends AggregateExpression<any, any> | AliasedExpression<any, any>>(
    expr: P,
  ): SelectQueryBuilder<T, TResult & ProjectionRow<P>, TRaw & ProjectionRow<P>>;
  /**
   * #372: expression-builder form. The callback receives the same
   * dialect-portable `e` context as `@ComputedColumn({ expression })` —
   * `e.col("alias.prop")`, `e.count(...)`, `e.iff(...)`, arithmetic — so
   * `COUNT(node.name) - 1 AS depth`-style projections need no raw SQL.
   *
   * @example
   * ```ts
   * qb.addSelect((e) => e.count("node.name").sub(1), "depth")
   * qb.addSelect((e) => e.col("c.rgt").sub(e.col("c.lft").add(1)).div(2).floor(), "children")
   * ```
   *
   * The column's key is added to the result type: `alias` when given, or
   * the alias of the returned expression.
   */
  addSelect<
    R extends ScalarExpression | AggregateExpression<any, any> | AliasedExpression<any, any>,
    N extends string = never,
  >(
    builder: (e: SelectExpressionContext) => R,
    alias?: N,
  ): SelectQueryBuilder<T, TResult & BuilderRow<R, N>, TRaw & BuilderRow<R, N>>;
  /**
   * Append a raw SQL or string column. With `alias`, the key is added to
   * the result type as `unknown`.
   */
  addSelect<N extends string>(
    expr: Sql | string,
    alias: N,
  ): SelectQueryBuilder<T, TResult & NamedColumn<N, unknown>, TRaw & NamedColumn<N, unknown>>;
  addSelect(expr: Sql | string): this;
  addSelect(
    expr:
      | Sql
      | string
      | AggregateExpression
      | AliasedExpression
      | ((
          e: SelectExpressionContext,
        ) => ScalarExpression | AggregateExpression | AliasedExpression),
    alias?: string,
  ): SelectQueryBuilder<T, any, any> {
    if (typeof expr === "function") {
      const result = expr(getExpressionContext());
      if (isScalarExpression(result)) {
        if (!alias) {
          throw new OrmError(
            OrmErrorCode.INVALID_QUERY,
            "addSelect(builder) with a scalar expression requires an alias: " +
              'addSelect((e) => ..., "alias") or return e.expr(...).as("alias").',
          );
        }
        const inner = result.renderer(
          internalState(this).columnResolver,
          this.dialectExpression,
        );
        this.selectExpressions.push(
          sql`${inner} AS ${raw(this.em.wrap(alias))}`,
        );
        return this;
      }
      if (isAliasedExpression(result)) return this.addSelect(result);
      if (isAggregateExpression(result)) {
        return this.addSelect(alias ? result.as(alias) : result);
      }
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        "addSelect(builder) must return an expression built from the provided " +
          "context — e.col(...), e.count(...), e.iff(...), or .as(alias) thereof.",
      );
    }
    if (isAliasedExpression(expr)) {
      // Route through `selectExpressions` so JSON path bindings survive;
      // these fragments are appended to the existing SELECT list at
      // build time.
      const inner = expr.renderer(
        internalState(this).columnResolver,
        this.dialectExpression,
      );
      this.selectExpressions.push(
        sql`${inner} AS ${raw(this.em.wrap(expr.alias))}`,
      );
      return this;
    }
    if (isAggregateExpression(expr)) {
      const resolvedAlias = expr.alias ?? alias ?? expr.getAlias();
      // Aggregates that carry bound parameters — a custom argRenderer
      // (`AVG(scalarExpr)`) or a `FILTER (WHERE …)` predicate — route through
      // the parameterized selectExpressions list so the bindings survive.
      // Plain column aggregates have no parameters and stay on the cheap
      // stringified path.
      if (this.aggregateNeedsParamPath(expr as AggregateExpression)) {
        const inner = expr.renderFunction(
          internalState(this).columnResolver,
          this.dialectExpression,
        );
        this.selectExpressions.push(
          sql`${inner} AS ${raw(this.em.wrap(resolvedAlias))}`,
        );
        return this;
      }
      const fn = expr.renderFunction(internalState(this).columnResolver);
      this.appendSelectFragment(`${fn.sql} AS ${this.em.wrap(resolvedAlias)}`);
      return this;
    }
    // A string follows the shared rule: bare `prop` / `alias.prop` is
    // resolved, an expression such as `COUNT(*)` is emitted verbatim.
    const exprStr =
      typeof expr === "string"
        ? this.resolveStringEntry(expr, "addSelect")
        : expr.sql;
    if (typeof expr === "string" && !alias) this.noteExplicitColumn(expr);
    this.appendSelectFragment(alias ? `${exprStr} AS ${this.em.wrap(alias)}` : exprStr);
    return this;
  }

  /**
   * Appends one SELECT-list fragment that `addSelect()` built as a string.
   *
   * An expression `select([...])` renders its own list and never reads
   * `selectColumns`, so a fragment added after it joins the parameterized
   * list instead — it used to be dropped from the SQL without a word.
   */
  private appendSelectFragment(fragment: string): void {
    if (this.aliasedProjections !== null) {
      this.selectExpressions.push(raw(fragment));
      return;
    }
    if (this.selectColumns === "*") {
      // A JOINED child's columns are in two tables.
      const own = this.tptSelectColumns ?? [`${this.em.wrap(this.alias)}.*`];
      this.selectColumns = [...own, fragment];
    } else {
      (this.selectColumns as string[]).push(fragment);
    }
  }

  /**
   * Enable SELECT DISTINCT.
   */
  setDistinct(value = true): this {
    this.distinct = value;
    return this;
  }

  // ── WHERE ────────────────────────────────────────────────

  /**
   * Add a WHERE condition. Supports multiple call signatures:
   *
   * 1. `where("name", "Alice")` → equals (main entity property)
   * 2. `where("age", ">=", 18)` → operator
   * 3. `where("u.firstName", "LIKE", "%John%")` → cross-entity with alias
   * 4. `where(Conditions.like(...))` → raw Sql
   *
   * String arguments are column references, never SQL. Passing a raw SQL
   * fragment (`where("u.id = :id", { id })`) throws `InvalidQueryError` —
   * use the `sql` template tag, `Conditions`, or the filter-object form.
   */
  where(condition: Sql): this;
  where(condition: ColumnCondition): this;
  where(condition: JsonPathCondition): this;
  where(condition: AggregateCondition): this;
  where(condition: LogicalCondition): this;
  where(condition: ConditionLike): this;
  where(clause: WhereClause<T> | WhereClause<T>[]): this;
  where(column: ColumnOf<T>, value: T[ColumnOf<T>] | Sql | null): this;
  where(column: ColumnOf<T>, operator: WhereOperator, value: any): this;
  where(column: string, value: any): this;
  where(column: string, operator: WhereOperator, value: any): this;
  where(
    columnOrCondition: string | Sql | ConditionLike | WhereClause<T> | WhereClause<T>[],
    operatorOrValue?: any,
    value?: any,
  ): this {
    if (typeof columnOrCondition === "string") {
      this.assertColumnRefString(columnOrCondition, "where");
      if (arguments.length === 3 && value === undefined) {
        value = resolveUndefinedOperatorValue("where", columnOrCondition, operatorOrValue);
      }
    }
    if (
      operatorOrValue === undefined &&
      value === undefined &&
      this.isPlainWhereClause(columnOrCondition)
    ) {
      const cond = this.whereClauseToSql(columnOrCondition);
      if (cond) this.whereClauses.push(cond);
      return this;
    }
    this.whereClauses.push(
      this.resolveCondition(columnOrCondition as any, operatorOrValue, value),
    );
    return this;
  }

  /**
   * Add an AND WHERE condition.
   */
  andWhere(condition: Sql): this;
  andWhere(condition: ColumnCondition): this;
  andWhere(condition: JsonPathCondition): this;
  andWhere(condition: AggregateCondition): this;
  andWhere(condition: LogicalCondition): this;
  andWhere(condition: ConditionLike): this;
  andWhere(clause: WhereClause<T> | WhereClause<T>[]): this;
  andWhere(column: ColumnOf<T>, value: T[ColumnOf<T>] | Sql | null): this;
  andWhere(column: ColumnOf<T>, operator: WhereOperator, value: any): this;
  andWhere(column: string, value: any): this;
  andWhere(column: string, operator: WhereOperator, value: any): this;
  andWhere(
    columnOrCondition: string | Sql | ConditionLike | WhereClause<T> | WhereClause<T>[],
    operatorOrValue?: any,
    value?: any,
  ): this {
    if (typeof columnOrCondition === "string") {
      this.assertColumnRefString(columnOrCondition, "andWhere");
      if (arguments.length === 3 && value === undefined) {
        value = resolveUndefinedOperatorValue("andWhere", columnOrCondition, operatorOrValue);
      }
    }
    if (
      operatorOrValue === undefined &&
      value === undefined &&
      this.isPlainWhereClause(columnOrCondition)
    ) {
      const cond = this.whereClauseToSql(columnOrCondition);
      if (cond) this.whereClauses.push(cond);
      return this;
    }
    this.whereClauses.push(
      this.resolveCondition(columnOrCondition as any, operatorOrValue, value),
    );
    return this;
  }

  /**
   * Add an OR WHERE condition (wrapped in parentheses with existing conditions).
   */
  orWhere(condition: Sql): this;
  orWhere(condition: ColumnCondition): this;
  orWhere(condition: JsonPathCondition): this;
  orWhere(condition: AggregateCondition): this;
  orWhere(condition: LogicalCondition): this;
  orWhere(condition: ConditionLike): this;
  orWhere(clause: WhereClause<T> | WhereClause<T>[]): this;
  orWhere(column: ColumnOf<T>, value: T[ColumnOf<T>] | Sql | null): this;
  orWhere(column: ColumnOf<T>, operator: WhereOperator, value: any): this;
  orWhere(column: string, value: any): this;
  orWhere(column: string, operator: WhereOperator, value: any): this;
  orWhere(
    columnOrCondition: string | Sql | ConditionLike | WhereClause<T> | WhereClause<T>[],
    operatorOrValue?: any,
    value?: any,
  ): this {
    if (typeof columnOrCondition === "string") {
      this.assertColumnRefString(columnOrCondition, "orWhere");
      if (arguments.length === 3 && value === undefined) {
        value = resolveUndefinedOperatorValue("orWhere", columnOrCondition, operatorOrValue);
      }
    }
    let cond: Sql | null;
    if (
      operatorOrValue === undefined &&
      value === undefined &&
      this.isPlainWhereClause(columnOrCondition)
    ) {
      cond = this.whereClauseToSql(columnOrCondition);
      // Empty clause ({} / []) — nothing to OR in.
      if (!cond) return this;
    } else {
      cond = this.resolveCondition(
        columnOrCondition as any,
        operatorOrValue,
        value,
      );
    }
    if (this.whereClauses.length === 0) {
      this.whereClauses.push(cond);
    } else {
      // Wrap existing AND clauses and add OR
      const existing = Conditions.and(this.whereClauses);
      this.whereClauses = [Conditions.or([existing, cond])];
    }
    return this;
  }

  /**
   * WHERE column IN (values). Supports `"alias.property"` notation.
   */
  whereIn(column: ColumnOf<T>, values: any[]): this;
  whereIn(column: string, values: any[]): this;
  whereIn(column: string, values: any[]): this {
    this.whereClauses.push(
      Conditions.in(this.resolveColumn(column), internalState(this).toStoredOperands(column, values)),
    );
    return this;
  }

  /**
   * WHERE column NOT IN (values). Supports `"alias.property"` notation.
   */
  whereNotIn(column: ColumnOf<T>, values: any[]): this;
  whereNotIn(column: string, values: any[]): this;
  whereNotIn(column: string, values: any[]): this {
    const operands = columnOperand(internalState(this).columnResolver, column, values);
    this.whereClauses.push(Conditions.notIn(this.resolveColumn(column), operands));
    return this;
  }

  /**
   * WHERE column IS NULL. Supports `"alias.property"` notation.
   */
  whereNull(column: ColumnOf<T>): this;
  whereNull(column: string): this;
  whereNull(column: string): this {
    this.whereClauses.push(Conditions.isNull(this.resolveColumn(column)));
    return this;
  }

  /**
   * WHERE column IS NOT NULL. Supports `"alias.property"` notation.
   */
  whereNotNull(column: ColumnOf<T>): this;
  whereNotNull(column: string): this;
  whereNotNull(column: string): this {
    this.whereClauses.push(Conditions.isNotNull(this.resolveColumn(column)));
    return this;
  }

  /**
   * WHERE column BETWEEN min AND max. Supports `"alias.property"` notation.
   */
  whereBetween(column: ColumnOf<T>, min: any, max: any): this;
  whereBetween(column: string, min: any, max: any): this;
  whereBetween(column: string, min: any, max: any): this {
    const [low, high] = columnOperand(internalState(this).columnResolver, column, [min, max]);
    this.whereClauses.push(Conditions.between(this.resolveColumn(column), low, high));
    return this;
  }

  /**
   * WHERE column LIKE pattern. Supports `"alias.property"` notation.
   */
  whereLike(column: ColumnOf<T>, pattern: string): this;
  whereLike(column: string, pattern: string): this;
  whereLike(column: string, pattern: string): this {
    this.whereClauses.push(Conditions.like(this.resolveColumn(column), pattern));
    return this;
  }

  // ── JOIN ─────────────────────────────────────────────────

  /**
   * Add a LEFT JOIN.
   *
   * Supports two forms:
   * 1. **String-based** (backward compatible): `leftJoin("posts", "p", "u.id = p.author_id")`
   * 2. **Entity-aware**: `leftJoin(User, "u", (join) => join.on("p.userId", "=", "u.id"))`
   */
  leftJoin(table: string, alias: string, condition: Sql | string): this;
  leftJoin<U>(entity: ClazzType<U>, alias: string, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  leftJoin<U>(ref: EntityRef<U>, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  leftJoin(
    tableOrEntity: string | ClazzType<any> | EntityRef<any>,
    aliasOrBuilder: string | ((join: JoinOnBuilder) => JoinOnBuilder),
    conditionOrBuilder?: Sql | string | ((join: JoinOnBuilder) => JoinOnBuilder),
  ): this {
    if (isEntityRef(tableOrEntity) && typeof aliasOrBuilder === "function") {
      return this.addEntityJoin("LEFT", tableOrEntity._entity, tableOrEntity._alias, aliasOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    if (typeof tableOrEntity === "function" && typeof conditionOrBuilder === "function") {
      return this.addEntityJoin("LEFT", tableOrEntity, aliasOrBuilder as string, conditionOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    return this.addJoin("LEFT", tableOrEntity as string, aliasOrBuilder as string, conditionOrBuilder as Sql | string);
  }

  /**
   * Add an INNER JOIN.
   *
   * Supports both string-based and entity-aware forms.
   */
  innerJoin(table: string, alias: string, condition: Sql | string): this;
  innerJoin<U>(entity: ClazzType<U>, alias: string, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  innerJoin<U>(ref: EntityRef<U>, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  innerJoin(
    tableOrEntity: string | ClazzType<any> | EntityRef<any>,
    aliasOrBuilder: string | ((join: JoinOnBuilder) => JoinOnBuilder),
    conditionOrBuilder?: Sql | string | ((join: JoinOnBuilder) => JoinOnBuilder),
  ): this {
    if (isEntityRef(tableOrEntity) && typeof aliasOrBuilder === "function") {
      return this.addEntityJoin("INNER", tableOrEntity._entity, tableOrEntity._alias, aliasOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    if (typeof tableOrEntity === "function" && typeof conditionOrBuilder === "function") {
      return this.addEntityJoin("INNER", tableOrEntity, aliasOrBuilder as string, conditionOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    return this.addJoin("INNER", tableOrEntity as string, aliasOrBuilder as string, conditionOrBuilder as Sql | string);
  }

  /**
   * Add a RIGHT JOIN.
   *
   * Supports both string-based and entity-aware forms.
   */
  rightJoin(table: string, alias: string, condition: Sql | string): this;
  rightJoin<U>(entity: ClazzType<U>, alias: string, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  rightJoin<U>(ref: EntityRef<U>, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  rightJoin(
    tableOrEntity: string | ClazzType<any> | EntityRef<any>,
    aliasOrBuilder: string | ((join: JoinOnBuilder) => JoinOnBuilder),
    conditionOrBuilder?: Sql | string | ((join: JoinOnBuilder) => JoinOnBuilder),
  ): this {
    if (isEntityRef(tableOrEntity) && typeof aliasOrBuilder === "function") {
      return this.addEntityJoin("RIGHT", tableOrEntity._entity, tableOrEntity._alias, aliasOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    if (typeof tableOrEntity === "function" && typeof conditionOrBuilder === "function") {
      return this.addEntityJoin("RIGHT", tableOrEntity, aliasOrBuilder as string, conditionOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder);
    }
    return this.addJoin("RIGHT", tableOrEntity as string, aliasOrBuilder as string, conditionOrBuilder as Sql | string);
  }

  /**
   * LEFT JOIN and automatically SELECT all columns from the joined entity.
   *
   * Equivalent to `leftJoin()` + `selectRaw()` for all joined entity columns.
   * The result includes both the main entity's and joined entity's columns.
   *
   * @example
   * ```ts
   * const results = await em
   *   .createQueryBuilder(Post, "p")
   *   .leftJoinAndSelect(User, "u", (j) => j.on("p.authorId", "=", "u.id"))
   *   .where("p.status", "published")
   *   .getRawMany();
   * // [{ id: 1, title: "...", u_id: 1, u_name: "Alice", u_email: "..." }, ...]
   * ```
   */
  leftJoinAndSelect<U>(entity: ClazzType<U>, alias: string, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  leftJoinAndSelect<U>(ref: EntityRef<U>, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  leftJoinAndSelect<U>(
    entityOrRef: ClazzType<U> | EntityRef<U>,
    aliasOrBuilder: string | ((join: JoinOnBuilder) => JoinOnBuilder),
    onBuilder?: (join: JoinOnBuilder) => JoinOnBuilder,
  ): this {
    if (isEntityRef(entityOrRef) && typeof aliasOrBuilder === "function") {
      return this.addEntityJoin("LEFT", entityOrRef._entity, entityOrRef._alias, aliasOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder, true);
    }
    return this.addEntityJoin("LEFT", entityOrRef as ClazzType<U>, aliasOrBuilder as string, onBuilder!, true);
  }

  /**
   * INNER JOIN and automatically SELECT all columns from the joined entity.
   * @see leftJoinAndSelect
   */
  innerJoinAndSelect<U>(entity: ClazzType<U>, alias: string, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  innerJoinAndSelect<U>(ref: EntityRef<U>, onBuilder: (join: JoinOnBuilder) => JoinOnBuilder): this;
  innerJoinAndSelect<U>(
    entityOrRef: ClazzType<U> | EntityRef<U>,
    aliasOrBuilder: string | ((join: JoinOnBuilder) => JoinOnBuilder),
    onBuilder?: (join: JoinOnBuilder) => JoinOnBuilder,
  ): this {
    if (isEntityRef(entityOrRef) && typeof aliasOrBuilder === "function") {
      return this.addEntityJoin("INNER", entityOrRef._entity, entityOrRef._alias, aliasOrBuilder as (join: JoinOnBuilder) => JoinOnBuilder, true);
    }
    return this.addEntityJoin("INNER", entityOrRef as ClazzType<U>, aliasOrBuilder as string, onBuilder!, true);
  }

  /**
   * Add a LEFT JOIN using a relation property name.
   * Automatically resolves the ON condition from @ManyToOne / @OneToMany / @OneToOne metadata.
   *
   * @example
   * ```ts
   * // Post has @ManyToOne(() => User) user property
   * em.createQueryBuilder(Post, "p")
   *   .leftJoinRelation("user", "u")   // auto: ON p.user_id = u.id
   *   .where("u.firstName", "LIKE", "%John%")
   * ```
   */
  leftJoinRelation(propertyName: string, alias: string): this {
    return this.addRelationJoin("LEFT", propertyName, alias);
  }

  /**
   * Add an INNER JOIN using a relation property name.
   * @see leftJoinRelation
   */
  innerJoinRelation(propertyName: string, alias: string): this {
    return this.addRelationJoin("INNER", propertyName, alias);
  }

  /**
   * LEFT JOIN using a relation property name and auto-SELECT all joined columns.
   *
   * @example
   * ```ts
   * em.createQueryBuilder(Post, "p")
   *   .leftJoinRelationAndSelect("author", "u")
   *   .getRawMany();
   * ```
   */
  leftJoinRelationAndSelect(propertyName: string, alias: string): this {
    return this.addRelationJoin("LEFT", propertyName, alias, true);
  }

  /**
   * INNER JOIN using a relation property name and auto-SELECT all joined columns.
   * @see leftJoinRelationAndSelect
   */
  innerJoinRelationAndSelect(propertyName: string, alias: string): this {
    return this.addRelationJoin("INNER", propertyName, alias, true);
  }

  // ── ORDER BY / GROUP BY / HAVING ────────────────────────

  /**
   * Set ORDER BY with type-safe column references.
   *
   * @example
   * ```ts
   * qb.orderBy({ createdAt: "DESC", name: "ASC" })
   * ```
   */
  orderBy(spec: OrderBySpec<T>): this;
  /**
   * QueryDSL-style: accept an {@link OrderExpression} from
   * `u.col.asc()` / `.desc().nullsLast()` etc. Replaces the existing
   * ORDER BY list so a single call can re-seed ordering.
   */
  orderBy(spec: OrderExpression): this;
  orderBy(spec: OrderBySpec<T> | OrderExpression): this {
    if (isOrderExpression(spec)) {
      this.orderByClauses = [];
      return this.pushOrderExpression(spec);
    }
    for (const key in spec) {
      const direction = (spec as OrderBySpec<T>)[key as ColumnOf<T>];
      if (direction) {
        this.orderByClauses.push({
          column: this.col(key),
          direction,
        });
      }
    }
    return this;
  }

  /**
   * Add a single ORDER BY clause. Supports `"alias.property"` notation,
   * an {@link OrderExpression} from `col.asc()/.desc().nullsLast()`, or
   * a {@link ScalarExpression} carrying parameter bindings (e.g.
   * `Expressions.dateTrunc(col, "week")`).
   *
   * A string follows the same rule as `selectRaw()` / `groupBy()`: a bare
   * `prop` / `alias.prop` is resolved through the alias registry, an
   * expression such as `UPPER(name)` is emitted verbatim (DB column names,
   * program literals only).
   */
  addOrderBy(expr: OrderExpression): this;
  addOrderBy(expr: ScalarExpression, direction: "ASC" | "DESC"): this;
  addOrderBy(column: ColumnExpression, direction: "ASC" | "DESC"): this;
  addOrderBy(column: ColumnOf<T>, direction: "ASC" | "DESC"): this;
  addOrderBy(column: string, direction: "ASC" | "DESC"): this;
  addOrderBy(
    columnOrExpr: string | OrderExpression | ScalarExpression | ColumnExpression,
    direction?: "ASC" | "DESC",
  ): this {
    if (isOrderExpression(columnOrExpr)) {
      return this.pushOrderExpression(columnOrExpr);
    }
    if (
      columnOrExpr !== null &&
      typeof columnOrExpr === "object" &&
      (columnOrExpr as { __isScalarExpression?: unknown }).__isScalarExpression === true
    ) {
      const rendered = (columnOrExpr as ScalarExpression).renderer(
        internalState(this).columnResolver,
        this.dialectExpression,
      );
      this.orderByClauses.push({
        column: rendered,
        direction: direction!,
      });
      return this;
    }
    if (
      columnOrExpr !== null &&
      typeof columnOrExpr === "object" &&
      (columnOrExpr as { __isColumnExpression?: unknown }).__isColumnExpression === true
    ) {
      this.orderByClauses.push({
        column: this.resolveColumn(
          (columnOrExpr as { toString(): string }).toString(),
        ),
        direction: direction!,
      });
      return this;
    }
    this.orderByClauses.push({
      column: this.resolveStringEntry(columnOrExpr as string, "addOrderBy"),
      direction: direction!,
    });
    return this;
  }

  /**
   * @internal Translate an {@link OrderExpression} (which may carry either
   * a deferred column ref or a pre-rendered aggregate fragment) into an
   * entry on `orderByClauses`.
   */
  private pushOrderExpression(expr: OrderExpression): this {
    let column: string | Sql;
    if (expr.renderer) {
      column = expr.renderer(
        internalState(this).columnResolver,
        this.dialectExpression,
      );
    } else if (expr.isRaw) {
      column = expr.ref;
    } else {
      column = this.resolveColumn(expr.ref);
    }
    this.orderByClauses.push({
      column,
      direction: expr.direction,
      nulls: expr.nulls,
      isRaw: expr.isRaw,
    });
    return this;
  }

  /**
   * Set GROUP BY columns. Supports `"alias.property"` notation,
   * raw `Sql` fragments (their bindings are preserved), and
   * {@link ScalarExpression} / {@link ColumnExpression} instances —
   * convenient when grouping by the same derived expression used in
   * SELECT (e.g. `Expressions.dateTrunc(col, "week")`).
   *
   * String entries follow the same rule as `selectRaw()`: a bare `prop` /
   * `alias.prop` is resolved through the alias registry (NamingStrategy,
   * `@Column({ name })`, identifier quoting), while anything carrying SQL
   * syntax — `UPPER(grp)`, `DATE(created_at)`, `val + 1` — is emitted
   * verbatim, so it must name DB columns and must never be assembled from
   * untrusted input. A bare name is always a column reference: to group by
   * a SELECT-list alias pass a `sql` fragment instead.
   */
  groupBy(columns: ColumnOf<T>[]): this;
  groupBy(columns: string[]): this;
  groupBy(
    columns: Array<string | Sql | ColumnExpression | ScalarExpression>,
  ): this;
  groupBy(
    columns: Array<string | Sql | ColumnExpression | ScalarExpression>,
  ): this {
    this.groupByCols = columns.map((c) =>
      this.renderGroupByEntry(c as unknown),
    );
    return this;
  }

  /** @internal Translate one GROUP BY entry into a parameterized Sql fragment. */
  private renderGroupByEntry(entry: unknown): Sql {
    if (typeof entry === "string") {
      return sql`${raw(this.resolveStringEntry(entry, "groupBy"))}`;
    }
    if (entry !== null && typeof entry === "object") {
      if ((entry as { __isScalarExpression?: unknown }).__isScalarExpression === true) {
        return (entry as {
          renderer: (r: ColumnResolver, d?: any) => Sql;
        }).renderer(internalState(this).columnResolver, this.dialectExpression);
      }
      if ((entry as { __isColumnExpression?: unknown }).__isColumnExpression === true) {
        return sql`${raw(this.resolveColumn((entry as { toString(): string }).toString()))}`;
      }
      if (typeof (entry as { sql?: unknown }).sql === "string") {
        return entry as Sql;
      }
    }
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `groupBy: unsupported entry of type ${typeof entry}`,
    );
  }

  /**
   * Add HAVING conditions (used with GROUP BY).
   *
   * Accepts raw SQL fragments or any QueryDSL condition — typically an
   * {@link AggregateCondition} from `u.id.count().gt(10)`. Column references
   * inside the condition are resolved through the alias registry so property
   * names honor NamingStrategy.
   */
  having(condition: Sql): this;
  having(condition: ConditionLike): this;
  having(condition: Sql | ConditionLike): this {
    this.havingClauses.push(
      resolveConditionInput(
        condition,
        "SelectQueryBuilder.having()",
        internalState(this).columnResolver,
        this.dialectExpression,
      ),
    );
    return this;
  }

  // ── LIMIT / OFFSET ──────────────────────────────────────

  /**
   * Set the maximum number of rows to return.
   */
  limit(count: number): this {
    this.limitValue = count;
    return this;
  }

  /**
   * Set the number of rows to skip.
   */
  offset(count: number): this {
    this.offsetValue = count;
    return this;
  }

  /**
   * Convenience: set both skip and take.
   */
  skip(count: number): this {
    this.offsetValue = count;
    return this;
  }

  take(count: number): this {
    this.limitValue = count;
    return this;
  }

  // ── LOCK / SOFT DELETE ──────────────────────────────────

  /**
   * Add FOR UPDATE lock.
   */
  forUpdate(): this {
    this.lockClause = "FOR UPDATE";
    return this;
  }

  /**
   * Add FOR SHARE lock.
   */
  forShare(): this {
    this.lockClause = lockClause(
      LockMode.PESSIMISTIC_READ,
      lockDialectOf(emInternals(this.em)._ctx),
    );
    return this;
  }

  /**
   * Add FOR UPDATE NOWAIT lock (MySQL 8.0+, PostgreSQL 9.5+).
   * Fails immediately if rows are already locked.
   */
  forUpdateNowait(): this {
    this.lockClause = "FOR UPDATE NOWAIT";
    return this;
  }

  /**
   * Add FOR UPDATE SKIP LOCKED lock (MySQL 8.0+, PostgreSQL 9.5+).
   * Skips rows that are already locked by other transactions.
   */
  forUpdateSkipLocked(): this {
    this.lockClause = "FOR UPDATE SKIP LOCKED";
    return this;
  }

  /**
   * Add FOR SHARE NOWAIT lock (MySQL 8.0+, PostgreSQL 9.5+).
   */
  forShareNowait(): this {
    this.lockClause = lockClause(
      LockMode.PESSIMISTIC_READ_NOWAIT,
      lockDialectOf(emInternals(this.em)._ctx),
    );
    return this;
  }

  /**
   * Add FOR SHARE SKIP LOCKED lock (MySQL 8.0+, PostgreSQL 9.5+).
   */
  forShareSkipLocked(): this {
    this.lockClause = lockClause(
      LockMode.PESSIMISTIC_READ_SKIP_LOCKED,
      lockDialectOf(emInternals(this.em)._ctx),
    );
    return this;
  }

  // ── INDEX HINTS ─────────────────────────────────────────

  /**
   * MySQL: USE INDEX (indexName)
   * Suggests an index for the optimizer to consider.
   */
  useIndex(indexName: string): this {
    this.indexHints.push({ type: "USE", indexName });
    return this;
  }

  /**
   * MySQL: FORCE INDEX (indexName)
   * Forces the optimizer to use a specific index.
   */
  forceIndex(indexName: string): this {
    this.indexHints.push({ type: "FORCE", indexName });
    return this;
  }

  /**
   * MySQL: IGNORE INDEX (indexName)
   * Tells the optimizer to ignore a specific index.
   */
  ignoreIndex(indexName: string): this {
    this.indexHints.push({ type: "IGNORE", indexName });
    return this;
  }

  /**
   * PostgreSQL: pg_hint_plan style hint comment.
   * Added as a hint comment before SELECT.
   *
   * @example
   * ```ts
   * qb.hint("IndexScan(o idx_order_date)")
   * ```
   *
   * The text goes into the comment as written, so text holding the comment
   * terminator (`*` then `/`, which would end the comment and run the rest as
   * SQL) throws `InvalidQueryError`.
   */
  hint(hintText: string): this {
    if (hintText.includes("*/")) {
      throw new InvalidQueryError(
        `hint() text must not contain "*/": it would close the hint comment and run the rest as SQL (got "${hintText}").`,
        `Pass only the pg_hint_plan hint, e.g. hint("IndexScan(o idx_order_date)").`,
      );
    }
    this.pgHints.push(hintText);
    return this;
  }

  /**
   * Include soft-deleted entities in results.
   */
  withDeleted(): this {
    this.withDeletedFlag = true;
    return this;
  }

  /**
   * Disable the automatic tenant predicate injection under the
   * `"tenant_column"` multi-tenancy strategy.
   *
   * By default, queries built against tenant-scoped entities are filtered by
   * `tenant_id = <currentTenant>`. Call this opt-out when you genuinely need
   * cross-tenant visibility (admin dashboards, background jobs, data migration).
   *
   * No-op when the strategy is not `"tenant_column"` or the entity is
   * `@NonTenantEntity()`. For context-wide opt-out use
   * `MetadataContext.runUnscoped()`.
   */
  withoutTenantScope(): this {
    this.withoutTenantScopeFlag = true;
    return this;
  }

  // ── VALIDATION ──────────────────────────────────────────

  /**
   * Attach a **row-level** validator. Each row returned by `getMany()` /
   * `getOne()` is passed through this validator before being returned.
   *
   * Accepts:
   * - A plain function: `(row) => row` (throw to reject)
   * - A zod schema (or anything with a `.parse()` method)
   *
   * By default, no validator is attached — zero overhead.
   *
   * @example
   * ```ts
   * // With zod
   * import { z } from "zod";
   * const UserRow = z.object({ id: z.number(), name: z.string() });
   *
   * const users = await em
   *   .createQueryBuilder(User, "u")
   *   .select(["id", "name"])
   *   .validate(UserRow)
   *   .getMany();  // throws ZodError if any row doesn't match
   *
   * // With a plain function
   * .validate((row) => {
   *   if (!row.name) throw new Error("name is required");
   *   return row;
   * })
   * ```
   */
  validate(validator: RowValidator<TResult>): this {
    this.rowValidator = validator;
    return this;
  }

  /**
   * Type-inferred schema-validated result — a Zod / Valibot / Effect
   * schema (anything with a `.parse(data)` method) is attached as the
   * row validator AND the query builder's `TResult` type narrows to
   * the schema's inferred output type.
   *
   * Combines `.validate(schema)` with a type-level reshaping — the
   * caller no longer needs to carry a separate generic for the SELECT
   * projection.
   *
   * @example
   * ```ts
   * import { z } from "zod";
   *
   * const UserRow = z.object({ id: z.number(), name: z.string() });
   *
   * const rows = await em
   *   .createQueryBuilder(User, "u")
   *   .select(["id", "name"])
   *   .selectSchema(UserRow)
   *   .getMany();
   * //    ^? Array<{ id: number; name: string }>   — inferred from UserRow
   * ```
   *
   * @remarks
   * The SELECT list is untouched — the caller is responsible for
   * projecting a compatible shape (e.g. via `.select([...])` or
   * `.as("alias")` projections). This method purely wires runtime
   * validation plus type inference.
   */
  selectSchema<TSchema extends { parse(data: unknown): unknown }>(
    schema: TSchema,
  ): SelectQueryBuilder<
    T,
    TSchema extends { parse(data: unknown): infer O } ? O : never,
    TRaw
  > {
    this.rowValidator = schema as unknown as RowValidator<TResult>;
    return this as unknown as SelectQueryBuilder<
      T,
      TSchema extends { parse(data: unknown): infer O } ? O : never,
      TRaw
    >;
  }

  /**
   * Attach an **array-level** validator. The entire result array is passed
   * through this validator before being returned from `getMany()`.
   *
   * Accepts:
   * - A plain function: `(rows) => rows` (throw to reject)
   * - A zod array schema (or anything with a `.parse()` method)
   *
   * @example
   * ```ts
   * import { z } from "zod";
   * const UsersArray = z.array(z.object({ id: z.number(), name: z.string() }));
   *
   * const users = await qb
   *   .select(["id", "name"])
   *   .validateArray(UsersArray)
   *   .getMany();
   * ```
   */
  validateArray(validator: ArrayValidator<TResult>): this {
    this.arrayValidatorFn = validator;
    return this;
  }

  // ── CONDITIONAL / COMPOSABLE ─────────────────────────────

  /**
   * Conditionally apply query modifications.
   *
   * Eliminates `if/else` blocks outside the query chain. When `condition`
   * is truthy (or returns truthy for lazy evaluation), `fn` is called.
   * Otherwise `elseFn` is called if provided. Always returns `this`.
   *
   * @example
   * ```ts
   * const users = await repo.createQueryBuilder("u")
   *   .when(!!searchName, qb => qb.where("name", "LIKE", `%${searchName}%`))
   *   .when(onlyActive, qb => qb.where("status", "active"),
   *                     qb => qb.withDeleted())
   *   .getMany();
   * ```
   */
  when(
    condition: boolean | (() => boolean),
    fn: (qb: this) => void,
    elseFn?: (qb: this) => void,
  ): this {
    const result = typeof condition === "function" ? condition() : condition;
    if (result) fn(this);
    else if (elseFn) elseFn(this);
    return this;
  }

  /**
   * Apply a composable query transform function.
   *
   * Use `pipe()` to extract reusable query logic into standalone functions
   * and compose them in a fluent chain.
   *
   * @example
   * ```ts
   * function withPagination<T>(page: number, size: number) {
   *   return (qb: SelectQueryBuilder<T>) =>
   *     qb.offset((page - 1) * size).limit(size);
   * }
   *
   * const users = await repo.createQueryBuilder("u")
   *   .pipe(withPagination(2, 20))
   *   .getMany();
   * ```
   *
   * The result is whatever `fn` returns, so a transform may widen the
   * result type, as `addSelect(count.as("n"))` does.
   */
  pipe<R = this>(fn: (qb: this) => R): R {
    return fn(this);
  }

  /**
   * Add a parenthesized group of AND conditions.
   *
   * All conditions inside the group are combined with AND, then the whole
   * group is appended to the existing WHERE with AND semantics.
   *
   * @example
   * ```ts
   * qb.where("active", true)
   *   .andWhereGroup(g => g
   *     .where("age", ">=", 18)
   *     .where("role", "user")
   *   )
   * // WHERE "active" = true AND ("age" >= 18 AND "role" = 'user')
   * ```
   */
  andWhereGroup(fn: (group: WhereGroupBuilder<T>) => void): this {
    const group = new WhereGroupBuilder<T>(
      internalState(this).columnResolver,
      (id) => this.em.wrap(id),
      this.dialectExpression,
    );
    fn(group);
    this.whereClauses.push(group.build());
    return this;
  }

  /**
   * Add a parenthesized group of conditions with OR semantics.
   *
   * All conditions inside the group are combined with AND. The resulting
   * group is OR-ed with the existing WHERE conditions.
   *
   * @example
   * ```ts
   * qb.where("status", "active")
   *   .orWhereGroup(g => g
   *     .where("role", "admin")
   *     .where("verified", true)
   *   )
   * // WHERE "status" = 'active' OR ("role" = 'admin' AND "verified" = true)
   * ```
   */
  orWhereGroup(fn: (group: WhereGroupBuilder<T>) => void): this {
    const group = new WhereGroupBuilder<T>(
      internalState(this).columnResolver,
      (id) => this.em.wrap(id),
      this.dialectExpression,
    );
    fn(group);
    const groupSql = group.build();
    if (this.whereClauses.length === 0) {
      this.whereClauses.push(groupSql);
    } else {
      const existing =
        this.whereClauses.length === 1
          ? this.whereClauses[0]
          : Conditions.and(this.whereClauses);
      this.whereClauses = [Conditions.or([existing, groupSql])];
    }
    return this;
  }

  // ── RELATION-AWARE QUERIES ─────────────────────────────

  /**
   * Filter entities that have at least one related entity matching the condition.
   *
   * Generates `WHERE EXISTS (SELECT 1 FROM related_table WHERE correlation AND ...)`.
   * Resolves relation metadata automatically from `@ManyToOne`, `@OneToMany`, `@OneToOne`.
   *
   * @param relation - Property name of the relation on the entity (e.g., "comments", "author")
   * @param fn - Optional callback to add extra conditions on the related entity
   *
   * @example
   * ```ts
   * // Posts that have at least one comment
   * qb.whereHas("comments").getMany();
   *
   * // Posts that have recent comments
   * qb.whereHas("comments", sub =>
   *   sub.where("createdAt", ">=", sevenDaysAgo)
   * ).getMany();
   * ```
   */
  whereHas(
    relation: string,
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): this {
    const subSql = this.buildRelationExistsSubquery(relation, fn);
    this.whereClauses.push(Conditions.exists(sql`(${subSql})`));
    return this;
  }

  /**
   * Filter entities that have NO related entities matching the condition.
   *
   * Generates `WHERE NOT EXISTS (SELECT 1 FROM related_table WHERE ...)`.
   *
   * @example
   * ```ts
   * // Posts without any comments
   * qb.whereNotHas("comments").getMany();
   * ```
   */
  whereNotHas(
    relation: string,
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): this {
    const subSql = this.buildRelationExistsSubquery(relation, fn);
    this.whereClauses.push(Conditions.notExists(sql`(${subSql})`));
    return this;
  }

  /**
   * Add a relation count as a scalar subquery in the SELECT clause.
   *
   * @param relation - Relation property name
   * @param alias - Column alias for the count (default: `${relation}_count`)
   * @param fn - Optional callback to filter which related entities are counted
   *
   * @example
   * ```ts
   * const users = await em.createQueryBuilder(User, "u")
   *   .withCount("posts", "postCount")
   *   .withCount("posts", "activePostCount", sub => sub.where("status", "published"))
   *   .getRawMany();
   * ```
   */
  withCount<R extends string, N extends string = `${R}_count`>(
    relation: R,
    alias?: N,
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): SelectQueryBuilder<
    T,
    TResult & NamedColumn<N, number | string>,
    TRaw & NamedColumn<N, number | string>
  > {
    const countSql = this.buildRelationCountSubquery(relation, fn);
    const colAlias = alias ?? `${relation}_count`;
    this.selectExpressions.push(
      sql`(${countSql}) AS ${raw(this.em.wrap(colAlias))}`,
    );
    // The same builder, its result type widened by the count column.
    return this as unknown as SelectQueryBuilder<
      T,
      TResult & NamedColumn<N, number | string>,
      TRaw & NamedColumn<N, number | string>
    >;
  }

  /**
   * Shorthand for `leftJoinRelationAndSelect(relation, alias)`.
   *
   * Loads a relation via LEFT JOIN and includes all its columns in the result.
   *
   * @example
   * ```ts
   * qb.loadRelation("author").loadRelation("comments").getMany();
   * ```
   */
  loadRelation(relation: string, alias?: string): this {
    return this.leftJoinRelationAndSelect(relation, alias ?? relation);
  }

  // ── SUBQUERY INTEGRATION ───────────────────────────────

  /**
   * Add `WHERE column IN (subquery)` using a type-safe SelectQueryBuilder.
   *
   * @example
   * ```ts
   * const activeUserIds = em.createQueryBuilder(User, "u2")
   *   .select(["id"])
   *   .where("status", "active");
   *
   * const posts = await em.createQueryBuilder(Post, "p")
   *   .whereInSubquery("authorId", activeUserIds)
   *   .getMany();
   * ```
   */
  whereInSubquery(
    column: ColumnOf<T>,
    subQb: SelectQueryBuilder<any, any>,
  ): this;
  whereInSubquery(
    column: string,
    subQb: SelectQueryBuilder<any, any>,
  ): this;
  whereInSubquery(
    column: string,
    subQb: SelectQueryBuilder<any, any>,
  ): this {
    const qualified = this.resolveColumn(column);
    const subSql = subQb.toSql();
    this.whereClauses.push(
      Conditions.inSubquery(qualified, sql`(${subSql})`),
    );
    return this;
  }

  /**
   * Add `WHERE NOT IN (subquery)`.
   */
  whereNotInSubquery(
    column: ColumnOf<T>,
    subQb: SelectQueryBuilder<any, any>,
  ): this;
  whereNotInSubquery(
    column: string,
    subQb: SelectQueryBuilder<any, any>,
  ): this;
  whereNotInSubquery(
    column: string,
    subQb: SelectQueryBuilder<any, any>,
  ): this {
    const qualified = this.resolveColumn(column);
    const subSql = subQb.toSql();
    this.whereClauses.push(
      Conditions.notInSubquery(qualified, sql`(${subSql})`),
    );
    return this;
  }

  /**
   * Add `WHERE EXISTS (subquery)` using a SelectQueryBuilder.
   *
   * @example
   * ```ts
   * const activePosts = em.createQueryBuilder(Post, "p2")
   *   .select(["id"])
   *   .where(sql`"p2"."author_id" = "u"."id"`);
   *
   * const users = await em.createQueryBuilder(User, "u")
   *   .whereExistsSubquery(activePosts)
   *   .getMany();
   * ```
   */
  whereExistsSubquery(subQb: SubqueryInput): this {
    const subSql = this.resolveSubquery(subQb).toSql();
    this.whereClauses.push(Conditions.exists(sql`(${subSql})`));
    return this;
  }

  /**
   * Add `WHERE NOT EXISTS (subquery)`.
   */
  whereNotExistsSubquery(subQb: SubqueryInput): this {
    const subSql = this.resolveSubquery(subQb).toSql();
    this.whereClauses.push(Conditions.notExists(sql`(${subSql})`));
    return this;
  }

  /**
   * Add a scalar subquery to the SELECT clause.
   *
   * Accepts either a pre-built sub-builder, or — for **correlated**
   * subqueries — a factory that receives an `outer` resolver (#372). The
   * resolver maps an outer `"alias.property"` reference to its escaped
   * identifier (`Sql` fragment), so the subquery can reference the outer
   * row without hand-writing dialect-specific identifiers.
   *
   * @example
   * ```ts
   * // Plain subquery (uncorrelated)
   * const latestComment = em.createQueryBuilder(Comment, "c")
   *   .select(["content"])
   *   .where(sql`"c"."post_id" = "p"."id"`)
   *   .orderBy({ createdAt: "DESC" })
   *   .limit(1);
   * qb.addSelectSubquery(latestComment, "latestComment");
   *
   * // Correlated subquery — per-node descendant post count (nested set)
   * em.createQueryBuilder(Category, "node")
   *   .addSelectSubquery(
   *     (outer) =>
   *       em.createQueryBuilder(Post, "p")
   *         .selectRaw(["COUNT(*)"])
   *         .innerJoin(Category, "a", (j) => j.on("p.categoryId", "=", "a.id"))
   *         .where(sql`${outer("a.lft")} BETWEEN ${outer("node.lft")} AND ${outer("node.rgt")}`),
   *     "postCount",
   *   );
   * ```
   */
  addSelectSubquery<N extends string>(
    subQb: SubqueryInput,
    alias: N,
  ): SelectQueryBuilder<T, TResult & NamedColumn<N, unknown>, TRaw & NamedColumn<N, unknown>> {
    const subSql = this.resolveSubquery(subQb).toSql();
    this.selectExpressions.push(
      sql`(${subSql}) AS ${raw(this.em.wrap(alias))}`,
    );
    return this as unknown as SelectQueryBuilder<
      T,
      TResult & NamedColumn<N, unknown>,
      TRaw & NamedColumn<N, unknown>
    >;
  }

  /**
   * #372: resolve a {@link SubqueryInput} — invoke factories with an
   * `outer` resolver bound to this builder's alias registry, so the
   * subquery can embed escaped outer-column references.
   */
  protected resolveSubquery(input: SubqueryInput): SelectQueryBuilder<any, any> {
    if (typeof input === "function") {
      return input((ref: string) => raw(this.resolveColumn(ref)));
    }
    return input;
  }

  // ── SCOPES ─────────────────────────────────────────────

  /**
   * Apply a named scope defined as a static property on the entity class.
   *
   * Scopes are reusable query fragments defined on the entity:
   * ```ts
   * @Entity()
   * class User {
   *   static scopes = {
   *     active: (qb: SelectQueryBuilder<User>) => qb.where("status", "active"),
   *     recent: (qb: SelectQueryBuilder<User>) => qb.orderBy({ createdAt: "DESC" }).limit(10),
   *   };
   * }
   * ```
   *
   * @example
   * ```ts
   * const users = await repo.createQueryBuilder("u")
   *   .applyScope("active")
   *   .applyScope("recent")
   *   .getMany();
   * ```
   */
  applyScope(name: string): this {
    const scopes = (this.entity as any).scopes;
    if (!scopes || typeof scopes[name] !== "function") {
      const available = scopes ? Object.keys(scopes).join(", ") : "none";
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `Scope "${name}" not found on entity ${this.entity.name}. Available: [${available}].`,
      );
    }
    scopes[name](this);
    return this;
  }

  // ── RAW APPEND ──────────────────────────────────────────

  /**
   * Append a raw SQL fragment to the query.
   */
  appendSql(fragment: Sql): this {
    this.extraSegments.push(fragment);
    return this;
  }

  // ── BUILD ───────────────────────────────────────────────

  /**
   * @internal This query as the rows of an `INSERT … SELECT`, with
   * `trailing` values added after its select list — the columns the INSERT
   * fills in itself. Rendered from a clone, so this builder is unchanged.
   *
   * The INSERT fills its columns by position, so a query that selects every
   * column implicitly is rejected: `*` follows the table's physical column
   * order, which the entity metadata does not determine.
   */
  toInsertSource(trailing: Array<{ alias: string; value: RawValue }>): Sql {
    if (this.selectColumns === "*" && this.aliasedProjections === null) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `An INSERT … SELECT fills its columns by position, so its query must select them explicitly; ` +
          `this ${this.entity.name} query selects every column. Call .select([...]) in the order of the INSERT's columns.`,
      );
    }
    const outputs = trailing.map(
      ({ alias, value }) => sql`${value} AS ${raw(this.em.wrap(alias))}`,
    );
    // PostgreSQL types a parameter in a DISTINCT select list as text, which
    // a timestamp or integer column then rejects. Outside the DISTINCT the
    // INSERT types it by its target column.
    if (outputs.length > 0 && this.distinct && emInternals(this.em)._ctx?.isPostgres?.()) {
      const src = raw(this.em.wrap("__src"));
      return sql`SELECT ${src}.*, ${join(outputs, ", ")} FROM (${this.toSql()}) AS ${src}`;
    }
    const source = this.clone();
    source.selectExpressions.push(...outputs);
    return source.toSql();
  }

  /**
   * Create a shallow clone of this query builder.
   * Useful for building variations of the same base query.
   */
  clone(): SelectQueryBuilder<T, TResult, TRaw> {
    const cloned = new SelectQueryBuilder<T, TResult, TRaw>(this.entity, this.alias, this.em);
    cloned.selectColumns = this.selectColumns === "*" ? "*" : [...this.selectColumns as string[]];
    cloned.distinct = this.distinct;
    cloned.whereClauses = [...this.whereClauses];
    cloned.orderByClauses = [...this.orderByClauses];
    cloned.groupByCols = [...this.groupByCols];
    cloned.havingClauses = [...this.havingClauses];
    cloned.joinClauses = [...this.joinClauses];
    cloned.limitValue = this.limitValue;
    cloned.offsetValue = this.offsetValue;
    cloned.lockClause = this.lockClause;
    cloned.cacheOption = this.cacheOption;
    cloned.withDeletedFlag = this.withDeletedFlag;
    cloned.withoutTenantScopeFlag = this.withoutTenantScopeFlag;
    cloned.extraSegments = [...this.extraSegments];
    cloned.rowValidator = this.rowValidator;
    cloned.arrayValidatorFn = this.arrayValidatorFn;
    cloned.selectedPropertyKeys = this.selectedPropertyKeys ? [...this.selectedPropertyKeys] : null;
    cloned.indexHints = [...this.indexHints];
    cloned.pgHints = [...this.pgHints];
    cloned.propertyToColumnMap = this.propertyToColumnMap;
    cloned.dialectExpression = this.dialectExpression;
    cloned.aliasRegistry = new Map(this.aliasRegistry);
    cloned.selectExpressions = [...this.selectExpressions];
    cloned.joinedSelections = [...this.joinedSelections];
    cloned.rootSelectExpanded = this.rootSelectExpanded;
    cloned.aliasedProjections = this.aliasedProjections
      ? [...this.aliasedProjections]
      : null;
    // Inheritance state
    cloned.inheritanceStrategy = this.inheritanceStrategy;
    cloned.isInheritanceChild = this.isInheritanceChild;
    cloned.isPolymorphicQuery = this.isPolymorphicQuery;
    cloned.discriminatorColumnName = this.discriminatorColumnName;
    cloned.discriminatorMap = this.discriminatorMap;
    cloned.tptParentInfo = this.tptParentInfo;
    cloned.tptRootColumn = this.tptRootColumn;
    cloned.tptSelectColumns = this.tptSelectColumns ? [...this.tptSelectColumns] : undefined;
    cloned.tptChildPrefixMap = this.tptChildPrefixMap;
    cloned.tptPolymorphicSelectColumns = this.tptPolymorphicSelectColumns
      ? [...this.tptPolymorphicSelectColumns] : undefined;
    cloned.tpcFromSql = this.tpcFromSql;
    const state = internalState(this);
    const clonedState = internalState(cloned);
    clonedState.polymorphicRootColumns = state.polymorphicRootColumns;
    clonedState.tpcRowPruner = state.tpcRowPruner;
    clonedState.stiRowShape = state.stiRowShape;
    clonedState.joinedChildColumns = state.joinedChildColumns;
    clonedState.explicitColumns = new Set(state.explicitColumns);
    clonedState.toOneAliases = new Set(state.toOneAliases);
    clonedState.unionAliases = new Set(state.unionAliases);
    clonedState.selectedJoins = new Set(state.selectedJoins);
    return cloned;
  }

  /**
   * Records `ref` — `prop` or `alias.prop` of the queried alias — as a
   * column the caller selected by name. Expressions and other aliases are
   * ignored.
   */
  private noteExplicitColumn(ref: string): void {
    const match = /^\s*(?:([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*$/.exec(ref);
    if (!match) return;
    const [, alias, property] = match;
    if (alias !== undefined && alias !== this.alias) return;
    internalState(this).explicitColumns.add(this.propertyToColumnMap?.get(property) ?? property);
  }
}

registerSelectQueryBuilder(SelectQueryBuilder);
