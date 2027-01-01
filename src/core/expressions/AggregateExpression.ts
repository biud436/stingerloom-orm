/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join } from "../../utils/sqlTag";
import type { ConditionLike, ColumnResolver } from "./ConditionLike";
import { columnOperand } from "./columnOperand";
import type { DialectExpression } from "../../dialects/DialectExpression";
import { OrderExpression } from "./OrderExpression";
import { ScalarExpression } from "./ScalarExpression";
import { renderExpressionArg } from "./expressionArg";
import { logicalConditionNotRegistered } from "./expressionErrors";

/**
 * Renderer for an aggregate's *argument* expression. Used when the
 * aggregate wraps something other than a single column reference —
 * e.g. `AVG(EXTRACT(EPOCH FROM (a - b)) / 3600)`. The query builder
 * calls this at build time with the same resolver / dialect that the
 * surrounding SELECT clause uses.
 */
export type AggregateArgRenderer = (
  resolveColumn: ColumnResolver,
  dialect?: DialectExpression,
) => Sql;

/**
 * Supported aggregate functions. Kept in sync with
 * `Conditions.ALLOWED_AGGREGATES` so validation is centralized.
 */
export type AggregateFunc = "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";

/**
 * The value a driver returns for an aggregate function, as the result type
 * of `select()` carries it. Types only: nothing is converted at run time.
 *
 * - `COUNT`: `number | string`. `pg` returns a `BIGINT` count as a string.
 * - `SUM`, `AVG`: `number | string | null`. `DECIMAL` / `NUMERIC` results
 *   arrive as strings, and both are `NULL` over no rows.
 * - `MIN`, `MAX`: `unknown`, the raw value of the column.
 */
export type AggregateValue<F extends AggregateFunc> = F extends "COUNT"
  ? number | string
  : F extends "SUM" | "AVG"
    ? number | string | null
    : unknown;

/**
 * A deferred aggregate expression — e.g. `COUNT(u.id)`, `SUM(u.price)`.
 *
 * Plays two roles:
 * 1. **In SELECT** — call `.as("alias")` and pass to `select()`/`addSelect()`.
 *    The query builder renders `FUNC(col) AS alias`.
 * 2. **In HAVING / WHERE** — comparison methods (`.eq`, `.gt`, etc.) return
 *    an {@link AggregateCondition} that implements {@link ConditionLike}.
 *
 * Created through `ColumnExpression.count()`, `.sum()`, `.avg()`, `.min()`, `.max()`,
 * `.countDistinct()`. Also available statically via the `Expressions` helper.
 *
 * @example
 * ```ts
 * const u = qAlias(User, "u");
 * const total = u.id.count();           // AggregateExpression
 *
 * qb.select(total.as("total"))          // SELECT COUNT(u.id) AS total
 *   .groupBy(["u.departmentId"])
 *   .having(total.gt(10));              // HAVING COUNT(u.id) > 10
 * ```
 */
export class AggregateExpression<
  V = unknown,
  A extends string | undefined = string | undefined,
> {
  readonly __isAggregateExpression = true as const;

  /**
   * Type only, never set: the value a driver returns for this aggregate,
   * which types its key in the result of `select()` / `addSelect()`.
   * `COUNT` is `number | string` (a `BIGINT` can arrive as a string),
   * `SUM` / `AVG` add `null` (no rows), and other aggregates are `unknown`.
   */
  declare readonly __value?: V;

  constructor(
    /** Deferred column reference (e.g. `"u.id"`). Resolved at build time. */
    readonly ref: string,
    readonly func: AggregateFunc,
    readonly distinct: boolean,
    /** User-provided alias via `.as("name")`. Undefined until set. */
    readonly alias: A,
    /**
     * Optional renderer for the aggregate's argument. When set, the
     * aggregate wraps the rendered fragment instead of resolving `ref`
     * as a single column — used by `Expressions.avg(scalarExpr)` etc.
     * `ref` is still consulted for {@link getAlias} so callers can
     * supply a stable default key.
     */
    readonly argRenderer?: AggregateArgRenderer,
    /**
     * Optional `FILTER (WHERE …)` predicate. When set, the aggregate only
     * sees rows matching the condition — rendered natively on
     * PostgreSQL/SQLite and rewritten to `FUNC(CASE WHEN … THEN … END)` on
     * MySQL. Set via {@link filter}.
     */
    readonly filterCondition?: ConditionLike,
  ) {}

  /**
   * Assign a result alias — produces `FUNC(col) AS alias` in SELECT.
   * Required for `getRawMany()` callers that expect predictable keys. A
   * literal alias becomes a key of the result type of `select()`.
   */
  as<N extends string>(alias: N): AggregateExpression<V, N> {
    return new AggregateExpression<V, N>(
      this.ref,
      this.func,
      this.distinct,
      alias,
      this.argRenderer,
      this.filterCondition,
    );
  }

  /**
   * Restrict this aggregate to rows matching `condition` via a SQL
   * `FILTER (WHERE …)` clause.
   *
   * Lets several differently-scoped aggregates share one `GROUP BY` pass
   * instead of separate queries — e.g. count active and churned users in a
   * single scan. PostgreSQL/SQLite emit native `FILTER`; MySQL is rewritten
   * to the equivalent `FUNC(CASE WHEN condition THEN arg END)`.
   *
   * @example
   * ```ts
   * const u = qAlias(User, "u");
   * qb.select([
   *   u.id.count().filter(u.status.eq("active")).as("active"),
   *   u.id.count().filter(u.status.eq("churned")).as("churned"),
   * ]);
   * // PG/SQLite: COUNT("u"."id") FILTER (WHERE "u"."status" = $1) AS "active", …
   * // MySQL:     COUNT(CASE WHEN `u`.`status` = ? THEN `u`.`id` END) AS `active`, …
   * ```
   */
  filter(condition: ConditionLike): AggregateExpression<V, A> {
    return new AggregateExpression<V, A>(
      this.ref,
      this.func,
      this.distinct,
      this.alias,
      this.argRenderer,
      condition,
    );
  }

  /**
   * Deterministic default alias when none was provided. Callers that rely on
   * raw column access (e.g. `getRawMany()`) should call `.as()` explicitly;
   * this fallback exists so `count()` still produces a stable, predictable
   * result key rather than driver-specific placeholder names.
   */
  getAlias(): string {
    if (this.alias) return this.alias;
    // Strip any leading alias prefix (`"u.id"` → `"id"`) for a cleaner default.
    const col = this.ref.includes(".") ? this.ref.split(".").pop()! : this.ref;
    return this.distinct
      ? `agg_${this.func.toLowerCase()}_distinct_${col}`
      : `agg_${this.func.toLowerCase()}_${col}`;
  }

  /** Build the SQL fragment for this aggregate (no AS clause). */
  renderFunction(
    resolveColumn: ColumnResolver,
    dialect?: DialectExpression,
  ): Sql {
    let inner: Sql;
    if (this.argRenderer) {
      inner = this.argRenderer(resolveColumn, dialect);
    } else if (this.ref === "*") {
      // COUNT(*) support: skip resolution when ref is literal "*".
      inner = sql`${raw("*")}`;
    } else {
      inner = sql`${raw(resolveColumn(this.ref))}`;
    }

    if (this.filterCondition) {
      const condition = this.filterCondition.resolve(resolveColumn, dialect);
      if (dialect) {
        return dialect.aggregateFilter({
          func: this.func,
          arg: inner,
          // Detect the `*` wildcard from the rendered argument so both the
          // direct (`ref === "*"`) and `Expressions.count("*")` (argRenderer)
          // paths are recognized — MySQL must substitute `1` inside the CASE.
          isStar: inner.sql.trim() === "*",
          distinct: this.distinct,
          condition,
        });
      }
      // No dialect supplied (e.g. a HAVING comparison resolved without one):
      // fall back to the SQL-standard FILTER form (PostgreSQL/SQLite).
      if (this.distinct) {
        return sql`${raw(this.func)}(DISTINCT ${inner}) FILTER (WHERE ${condition})`;
      }
      return sql`${raw(this.func)}(${inner}) FILTER (WHERE ${condition})`;
    }

    if (this.distinct) {
      return sql`${raw(this.func)}(DISTINCT ${inner})`;
    }
    return sql`${raw(this.func)}(${inner})`;
  }

  // ── Comparison methods → AggregateCondition ───────────────

  eq(value: any): AggregateCondition {
    return new AggregateCondition(this, "=", value);
  }
  neq(value: any): AggregateCondition {
    return new AggregateCondition(this, "!=", value);
  }
  gt(value: any): AggregateCondition {
    return new AggregateCondition(this, ">", value);
  }
  gte(value: any): AggregateCondition {
    return new AggregateCondition(this, ">=", value);
  }
  lt(value: any): AggregateCondition {
    return new AggregateCondition(this, "<", value);
  }
  lte(value: any): AggregateCondition {
    return new AggregateCondition(this, "<=", value);
  }
  between(min: any, max: any): AggregateCondition {
    return new AggregateCondition(this, "BETWEEN", [min, max]);
  }

  // ── Scalar bridge (#372) — arithmetic on aggregate results ──

  /**
   * Convert this aggregate into a {@link ScalarExpression} so the full
   * scalar DSL (arithmetic, CAST, ordering helpers) composes on top of
   * the aggregate result.
   *
   * @example
   * ```ts
   * e.count("node.name").toScalar().sub(1)   // COUNT(node.name) - 1
   * ```
   */
  toScalar(): ScalarExpression {
    return new ScalarExpression((resolveColumn, dialect) =>
      this.renderFunction(resolveColumn, dialect),
    );
  }

  /** `agg + right` — shorthand for `.toScalar().add(right)`. */
  add(right: unknown): ScalarExpression {
    return this.toScalar().add(right);
  }
  /** `agg - right` — e.g. `COUNT(node.name) - 1 AS depth` in nested-set queries. */
  sub(right: unknown): ScalarExpression {
    return this.toScalar().sub(right);
  }
  /** `agg * right` — shorthand for `.toScalar().mul(right)`. */
  mul(right: unknown): ScalarExpression {
    return this.toScalar().mul(right);
  }
  /** `agg / right` — shorthand for `.toScalar().div(right)`. */
  div(right: unknown): ScalarExpression {
    return this.toScalar().div(right);
  }

  // ── Ordering helpers — use the aggregate as an ORDER BY target ──

  asc(): OrderExpression {
    return new OrderExpression(
      this.ref,
      "ASC",
      undefined,
      false,
      (resolveColumn, dialect) => this.renderFunction(resolveColumn, dialect),
    );
  }
  desc(): OrderExpression {
    return new OrderExpression(
      this.ref,
      "DESC",
      undefined,
      false,
      (resolveColumn, dialect) => this.renderFunction(resolveColumn, dialect),
    );
  }

  // ── Window function (Tier 3) ──────────────────────────

  /**
   * Start a window-function chain. Returns a {@link WindowBuilder}
   * that accepts PARTITION BY, ORDER BY, and ROWS/RANGE frame clauses
   * before being finalized with `.as(alias)` or `.toScalar()`.
   *
   * @example
   * ```ts
   * qb.select([
   *   u.score.sum().over()
   *     .partitionBy(u.teamId)
   *     .orderBy(u.createdAt.desc())
   *     .rowsBetween("UNBOUNDED PRECEDING", "CURRENT ROW")
   *     .as("running_total"),
   * ]);
   * ```
   */
  over(): WindowBuilder {
    return new WindowBuilder(this);
  }
}

// Imported after the class body to keep a one-way value dependency:
// WindowExpression depends on AggregateExpression as a type only, so
// AggregateExpression can freely construct WindowBuilder without
// forming a compile-time cycle.
import { WindowBuilder } from "./WindowExpression";

/**
 * Build an aggregate over an arbitrary scalar/column-style expression.
 *
 * Use when the aggregate's argument is not a single column reference —
 * e.g. `AVG(EXTRACT(EPOCH FROM (a - b)) / 3600)`, `SUM(CASE WHEN …)`.
 * The `arg` may be a {@link ScalarExpression}, a {@link ColumnExpression},
 * or a `"alias.prop"` string.
 *
 * @example
 * ```ts
 * const i = qAlias(Issue, "i");
 * const cycleHours = Expressions.dateDiff(i.completedAt, i.createdAt, "second")
 *   .floatValue()
 *   .div(3600);
 * qb.select([Expressions.aggregate("AVG", cycleHours).as("avgHours")]);
 * ```
 */
export function aggregateOver<F extends AggregateFunc>(
  func: F,
  arg: unknown,
  options: { distinct?: boolean; defaultAlias?: string } = {},
): AggregateExpression<AggregateValue<F>, undefined> {
  const distinct = options.distinct === true;
  const defaultAlias = options.defaultAlias ?? `expr`;
  return new AggregateExpression<AggregateValue<F>, undefined>(
    defaultAlias,
    func,
    distinct,
    undefined,
    (resolveColumn, dialect) =>
      renderAggregateArg(arg, resolveColumn, dialect),
  );
}

/** @internal Render an aggregate argument — scalar / column / "alias.col" string. */
function renderAggregateArg(
  arg: unknown,
  resolveColumn: ColumnResolver,
  dialect: DialectExpression | undefined,
): Sql {
  // `"*"` is a wildcard, not a column reference — emit it verbatim so
  // `Expressions.count("*")` renders `COUNT(*)` instead of being routed
  // through the alias-aware resolver (which would qualify it as
  // `alias."*"` and produce an "unknown column" error).
  if (arg === "*") {
    return sql`*`;
  }
  return renderExpressionArg(arg, resolveColumn, dialect, "column");
}

/**
 * Type guard — true if `value` is an {@link AggregateExpression}.
 */
export function isAggregateExpression(
  value: unknown,
): value is AggregateExpression {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __isAggregateExpression?: unknown })
      .__isAggregateExpression === true
  );
}

/**
 * A deferred HAVING/WHERE condition comparing an {@link AggregateExpression}
 * to a scalar (or BETWEEN range).
 *
 * Implements {@link ConditionLike}, so it can be passed anywhere the query
 * builder accepts conditions: `where()`, `andWhere()`, `having()`.
 */
export class AggregateCondition implements ConditionLike {
  readonly __isCondition = true as const;
  readonly __isAggregateCondition = true as const;

  constructor(
    readonly aggregate: AggregateExpression,
    readonly operator: string,
    readonly value: any,
  ) {}

  resolve(resolveColumn: ColumnResolver, dialect?: DialectExpression): Sql {
    const fn = this.aggregate.renderFunction(resolveColumn, dialect);
    const op = this.operator;
    // Unwrap an expression operand on the right-hand side so a HAVING
    // clause can relate two aggregates (`SUM(revenue) > SUM(cost)`) or
    // compare an aggregate against a grouped column. Plain primitives
    // stay bound as parameters.
    const { ref, func, argRenderer } = this.aggregate;
    // MIN and MAX give a value of the column, the others a number.
    const ofColumn = !argRenderer && (func === "MIN" || func === "MAX");
    const rhs = (v: unknown): Sql =>
      isAggregateExpression(v)
        ? v.renderFunction(resolveColumn, dialect)
        : renderExpressionArg(ofColumn ? columnOperand(resolveColumn, ref, v) : v, resolveColumn, dialect);

    if (op === "BETWEEN") {
      const [min, max] = this.value as [any, any];
      return sql`${fn} BETWEEN ${rhs(min)} AND ${rhs(max)}`;
    }

    if (Array.isArray(this.value) && (op === "IN" || op === "NOT IN")) {
      const values = this.value as any[];
      const placeholders = values.map((v) => rhs(v));
      return sql`${fn} ${raw(op)} (${join(placeholders, ", ")})`;
    }

    return sql`${fn} ${raw(op)} ${rhs(this.value)}`;
  }

  /** Compose with another condition using AND (LogicalCondition). */
  and(other: ConditionLike): ConditionLike {
    return LogicalComposer.and(this, other);
  }
  /** Compose with another condition using OR (LogicalCondition). */
  or(other: ConditionLike): ConditionLike {
    return LogicalComposer.or(this, other);
  }
  /** Negate this aggregate condition. */
  not(): ConditionLike {
    return LogicalComposer.not(this);
  }
}

/**
 * Type guard — true if `value` is an {@link AggregateCondition}.
 */
export function isAggregateCondition(
  value: unknown,
): value is AggregateCondition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __isAggregateCondition?: unknown })
      .__isAggregateCondition === true
  );
}

/**
 * @internal Tiny indirection layer so this file does not form an import
 * cycle with `LogicalCondition.ts`. The real implementation registers
 * itself at module load time via {@link registerLogicalComposer}.
 */
type LogicalComposerFns = {
  and(a: ConditionLike, b: ConditionLike): ConditionLike;
  or(a: ConditionLike, b: ConditionLike): ConditionLike;
  not(a: ConditionLike): ConditionLike;
};

const logicalComposerMissing = (): never => {
  throw logicalConditionNotRegistered();
};

let LogicalComposer: LogicalComposerFns = {
  and: logicalComposerMissing,
  or: logicalComposerMissing,
  not: logicalComposerMissing,
};

/**
 * @internal Wire up the logical-composer functions after LogicalCondition
 * has been loaded. Called once from `LogicalCondition.ts`.
 */
export function registerLogicalComposer(fns: LogicalComposerFns): void {
  LogicalComposer = fns;
}
