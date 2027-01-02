/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join } from "../../utils/sqlTag";
import type {
  ColumnJsonMeta,
  DialectExpression,
} from "../../dialects/DialectExpression";
import type { ConditionLike, ColumnResolver } from "./ConditionLike";
import { AliasedExpression } from "./AliasedExpression";
import { jsonPathDialectRequired, jsonPathText, renderExpression, renderExpressionArg } from "./expressionArg";

/**
 * A segment of a JSON navigation path.
 *
 * Strings navigate object keys (`{"a": {...}}` → `"a"`); numbers navigate array
 * indices (`[{...}, {...}]` → `0`).
 */
export type JsonPathSegment = string | number;

/**
 * The shape of the condition produced by a {@link JsonPathExpression}.
 *
 * @internal
 */
export type JsonConditionKind =
  | "compare"            // extract-as-text compared to a value via binary operator
  | "in"                 // extract-as-text IN (values)
  | "notIn"
  | "isNull"
  | "isNotNull"
  | "between"
  | "contains"           // delegates to DialectExpression.jsonContains
  | "hasKey"             // delegates to DialectExpression.jsonHasKey
  | "arrayLengthCompare" // jsonArrayLength(...) compared to a value
  | "typeOfCompare";     // jsonTypeOf(...) compared to a value

/**
 * Parse a dot-bracket JSON path string like `"profile.tags[0].name"` or
 * `'items["nested key"][2].value'` into individual segments.
 */
export function parseJsonPath(path: string): JsonPathSegment[] {
  const segs: JsonPathSegment[] = [];
  // Identifier chunk | [index] | ["quoted string"]
  const re = /([^.[\]"]+)|\[(\d+)\]|\["((?:[^"\\]|\\.)*)"\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path)) !== null) {
    if (m[1] !== undefined) {
      segs.push(m[1]);
    } else if (m[2] !== undefined) {
      segs.push(Number(m[2]));
    } else if (m[3] !== undefined) {
      segs.push(m[3].replace(/\\(.)/g, "$1"));
    }
  }
  return segs;
}

/**
 * A deferred WHERE condition over a JSON path.
 *
 * Created by {@link JsonPathExpression} methods (`.eq()`, `.contains()`, etc.)
 * and resolved at build time by the query builder, which supplies both the
 * qualified column name and the target driver's {@link DialectExpression}.
 */
export class JsonPathCondition implements ConditionLike {
  readonly __isCondition = true as const;
  readonly __jsonPathCondition = true as const;
  constructor(
    readonly ref: string,
    readonly path: ReadonlyArray<JsonPathSegment>,
    readonly kind: JsonConditionKind,
    readonly operator?: string,
    readonly value?: unknown,
    readonly meta?: ColumnJsonMeta,
  ) {}

  /** @internal Resolve against a column resolver and dialect expression. */
  resolve(
    resolveColumn: ColumnResolver,
    dialectExpression?: DialectExpression,
  ): Sql {
    if (!dialectExpression) {
      throw jsonPathDialectRequired("JsonPathCondition.resolve()");
    }
    const column = resolveColumn(this.ref);
    const m = this.meta;
    switch (this.kind) {
      case "isNull":
        return sql`${jsonPathText(dialectExpression, column, this.path, m)} IS NULL`;
      case "isNotNull":
        return sql`${jsonPathText(dialectExpression, column, this.path, m)} IS NOT NULL`;
      case "compare": {
        const { text, values } = this.operands(dialectExpression, resolveColumn, [this.value]);
        return sql`${text} ${raw(this.operator!)} ${values[0]}`;
      }
      case "in":
      case "notIn": {
        const list = (this.value as unknown[]) ?? [];
        if (list.length === 0) {
          return this.kind === "in" ? sql`1 = 0` : sql`1 = 1`;
        }
        const { text, values } = this.operands(dialectExpression, resolveColumn, list);
        const op = this.kind === "in" ? "IN" : "NOT IN";
        return sql`${text} ${raw(op)} (${join(values, ", ")})`;
      }
      case "between": {
        const { text, values } = this.operands(
          dialectExpression,
          resolveColumn,
          this.value as [unknown, unknown],
        );
        return sql`${text} BETWEEN ${values[0]} AND ${values[1]}`;
      }
      case "contains":
        return dialectExpression.jsonContains(column, this.path, this.value, m);
      case "hasKey":
        return dialectExpression.jsonHasKey(column, this.path, this.value as string, m);
      case "arrayLengthCompare": {
        const lenExpr = dialectExpression.jsonArrayLength(column, this.path, m);
        return sql`${lenExpr} ${raw(this.operator!)} ${renderExpressionArg(this.value, resolveColumn, dialectExpression)}`;
      }
      case "typeOfCompare": {
        const typeExpr = dialectExpression.jsonTypeOf(column, this.path, m);
        return sql`${typeExpr} ${raw(this.operator!)} ${renderExpressionArg(this.value, resolveColumn, dialectExpression)}`;
      }
    }
  }

  /** The text at the path and what it is compared with, for this dialect. */
  private operands(
    dialect: DialectExpression,
    resolveColumn: ColumnResolver,
    values: readonly unknown[],
  ): { text: Sql; values: Sql[] } {
    const column = resolveColumn(this.ref);
    const expressions = values.map((v) => renderExpression(v, resolveColumn, dialect));
    const text = expressions.some((e) => e !== undefined)
      ? jsonPathText(dialect, column, this.path, this.meta)
      : dialect.jsonExtract(column, this.path, true, this.meta);
    // A Date is an ISO string in a document, as JSON.stringify() writes it.
    const stored = values
      .filter((_, i) => expressions[i] === undefined)
      .map((v) => (v instanceof Date ? v.toJSON() : v));
    const ordering = this.kind === "between" || /^[<>]=?$/.test(this.operator ?? "");
    const adjusted = dialect.jsonOperands?.(text, stored, ordering) ?? { text, values: stored };
    let next = 0;
    return {
      text: adjusted.text,
      values: expressions.map((e) => e ?? sql`${adjusted.values[next++] as any}`),
    };
  }
}

/**
 * Type guard — true if `value` is a {@link JsonPathCondition}.
 */
export function isJsonPathCondition(value: unknown): value is JsonPathCondition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as any).__jsonPathCondition === true
  );
}

/**
 * A scalar subexpression produced by `arrayLength()` or `typeOf()`.
 *
 * Exposes comparison operators that return {@link JsonPathCondition}s tagged
 * with the appropriate kind so the query builder can render the right
 * dialect-specific function call.
 */
export class JsonScalarExpression {
  readonly __isJsonScalarExpression = true as const;

  constructor(
    private readonly ref: string,
    private readonly path: ReadonlyArray<JsonPathSegment>,
    private readonly scalarKind: "arrayLength" | "typeOf",
    private readonly meta?: ColumnJsonMeta,
  ) {}

  private get compareKind(): JsonConditionKind {
    return this.scalarKind === "arrayLength" ? "arrayLengthCompare" : "typeOfCompare";
  }

  /** @internal The array length or the type name, without a comparison. */
  renderFunction(resolveColumn: ColumnResolver, dialect?: DialectExpression): Sql {
    if (!dialect) throw jsonPathDialectRequired(`${this.scalarKind}()`);
    const column = resolveColumn(this.ref);
    return this.scalarKind === "arrayLength"
      ? dialect.jsonArrayLength(column, this.path, this.meta)
      : dialect.jsonTypeOf(column, this.path, this.meta);
  }

  private make(operator: string, value: unknown): JsonPathCondition {
    return new JsonPathCondition(
      this.ref,
      this.path,
      this.compareKind,
      operator,
      value,
      this.meta,
    );
  }

  eq(value: number | string): JsonPathCondition { return this.make("=", value); }
  neq(value: number | string): JsonPathCondition { return this.make("!=", value); }
  gt(value: number): JsonPathCondition { return this.make(">", value); }
  gte(value: number): JsonPathCondition { return this.make(">=", value); }
  lt(value: number): JsonPathCondition { return this.make("<", value); }
  lte(value: number): JsonPathCondition { return this.make("<=", value); }
}

/** @internal The set of method names that a JsonPathExpression proxy exposes. */
const JSON_EXPR_METHODS = new Set<string>([
  "_ref",
  "_path",
  "_meta",
  "_isJsonPathExpression",
  "path",
  "eq",
  "neq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "notLike",
  "in",
  "notIn",
  "isNull",
  "isNotNull",
  "between",
  "contains",
  "hasKey",
  "arrayLength",
  "typeOf",
  "as",
  "toString",
  "valueOf",
  "constructor",
]);

/**
 * Backing class for {@link JsonPathExpression}. Users interact with a `Proxy`
 * wrapping one of these; property access on the proxy that is not a method
 * name is treated as a JSON path segment extension.
 */
class JsonPathExpressionBase {
  readonly _isJsonPathExpression = true as const;
  constructor(
    readonly _ref: string,
    readonly _path: ReadonlyArray<JsonPathSegment>,
    readonly _meta?: ColumnJsonMeta,
  ) {}

  /** Append a dot-bracket path string (e.g. `"a.b[0].c"`). */
  path(str: string): JsonPathExpression {
    return makeJsonPathExpression(
      this._ref,
      [...this._path, ...parseJsonPath(str)],
      this._meta,
    );
  }

  eq(value: unknown): JsonPathCondition {
    if (value === null) return this.isNull();
    return new JsonPathCondition(this._ref, this._path, "compare", "=", value, this._meta);
  }
  neq(value: unknown): JsonPathCondition {
    if (value === null) return this.isNotNull();
    return new JsonPathCondition(this._ref, this._path, "compare", "!=", value, this._meta);
  }
  ne(value: unknown): JsonPathCondition {
    return this.neq(value);
  }
  gt(value: unknown): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "compare", ">", value, this._meta);
  }
  gte(value: unknown): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "compare", ">=", value, this._meta);
  }
  lt(value: unknown): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "compare", "<", value, this._meta);
  }
  lte(value: unknown): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "compare", "<=", value, this._meta);
  }
  like(pattern: string): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "compare", "LIKE", pattern, this._meta);
  }
  notLike(pattern: string): JsonPathCondition {
    return new JsonPathCondition(
      this._ref,
      this._path,
      "compare",
      "NOT LIKE",
      pattern,
      this._meta,
    );
  }

  in(values: unknown[]): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "in", undefined, values, this._meta);
  }
  notIn(values: unknown[]): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "notIn", undefined, values, this._meta);
  }
  isNull(): JsonPathCondition {
    return new JsonPathCondition(this._ref, this._path, "isNull", undefined, undefined, this._meta);
  }
  isNotNull(): JsonPathCondition {
    return new JsonPathCondition(
      this._ref,
      this._path,
      "isNotNull",
      undefined,
      undefined,
      this._meta,
    );
  }
  between(min: unknown, max: unknown): JsonPathCondition {
    return new JsonPathCondition(
      this._ref,
      this._path,
      "between",
      undefined,
      [min, max],
      this._meta,
    );
  }

  /** JSON containment: does the sub-document at this path contain `value`? */
  contains(value: unknown): JsonPathCondition {
    return new JsonPathCondition(
      this._ref,
      this._path,
      "contains",
      undefined,
      value,
      this._meta,
    );
  }

  /** Does the object at this path have the given key? */
  hasKey(key: string): JsonPathCondition {
    return new JsonPathCondition(
      this._ref,
      this._path,
      "hasKey",
      undefined,
      key,
      this._meta,
    );
  }

  /** Length of the array at this path, as a comparable scalar. */
  arrayLength(): JsonScalarExpression {
    return new JsonScalarExpression(this._ref, this._path, "arrayLength", this._meta);
  }

  /** JSON type at this path (`'object'`, `'array'`, `'string'`, …), as a comparable scalar. */
  typeOf(): JsonScalarExpression {
    return new JsonScalarExpression(this._ref, this._path, "typeOf", this._meta);
  }

  /**
   * Tag this JSON extraction for SELECT with a result alias.
   *
   * Emits a dialect-specific extraction (`JSON_UNQUOTE(JSON_EXTRACT(…))`
   * on MySQL, `#>>` on PostgreSQL, `json_extract()` on SQLite) returned
   * as text, followed by `AS <alias>`. Only meaningful when passed to
   * `select()` / `addSelect()`.
   *
   * @example
   * ```ts
   * qb.select([u.metadata.profile.email.as("contact")]).getRawMany();
   * ```
   */
  as<N extends string>(alias: N): AliasedExpression<unknown, N> {
    const ref = this._ref;
    const path = this._path;
    const meta = this._meta;
    return new AliasedExpression(alias, (resolveColumn, dialect) => {
      if (!dialect) {
        throw jsonPathDialectRequired("JsonPathExpression.as()");
      }
      return jsonPathText(dialect, resolveColumn(ref), path, meta);
    });
  }

  toString(): string {
    if (this._path.length === 0) return this._ref;
    return `${this._ref}:${this._path.join(".")}`;
  }
}

/**
 * A typed JSON-column navigator with condition builders.
 *
 * @example
 * ```ts
 * const u = qAlias(User, "u");
 * qb.where(u.metadata.profile.email.eq("alice@example.com"))
 *   .andWhere(u.metadata.path("tags[0].name").like("%admin%"))
 *   .andWhere(u.metadata.hasKey("profile"))
 *   .andWhere(u.metadata.tags.arrayLength().gt(3));
 * ```
 */
export type JsonPathExpression = JsonPathExpressionBase & {
  readonly [key: string]: JsonPathExpression;
} & {
  readonly [index: number]: JsonPathExpression;
};

/**
 * @internal Build a proxy-wrapped {@link JsonPathExpression} for the given
 * column reference and initial path.
 */
export function makeJsonPathExpression(
  ref: string,
  path: ReadonlyArray<JsonPathSegment> = [],
  meta?: ColumnJsonMeta,
): JsonPathExpression {
  const base = new JsonPathExpressionBase(ref, path, meta);
  return new Proxy(base, {
    get(target: JsonPathExpressionBase, prop: string | symbol): unknown {
      if (typeof prop === "symbol") return (target as any)[prop];
      if (JSON_EXPR_METHODS.has(prop)) {
        return (target as any)[prop];
      }
      const seg: JsonPathSegment = /^-?\d+$/.test(prop) ? Number(prop) : prop;
      return makeJsonPathExpression(target._ref, [...target._path, seg], target._meta);
    },
  }) as JsonPathExpression;
}

/** Type guard — true if `value` is a `JsonPathExpression`. */
export function isJsonPathExpression(value: unknown): value is JsonPathExpression {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as any)._isJsonPathExpression === true
  );
}
