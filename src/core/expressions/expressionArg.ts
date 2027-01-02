/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, isSqlFragment, raw } from "../../utils/sqlTag";
import type {
  ColumnJsonMeta,
  DialectExpression,
  ValueTyping,
} from "../../dialects/DialectExpression";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import type { ColumnResolver } from "./ConditionLike";

/** @internal The error of a JSON path rendered without a dialect. */
export function jsonPathDialectRequired(feature: string): OrmError {
  return new OrmError(
    OrmErrorCode.INVALID_QUERY,
    `${feature} requires a DialectExpression. Ensure the query builder was ` +
      "created via EntityManager.createQueryBuilder() — JSON path operators " +
      "render different SQL per dialect (`->>`, JSON_EXTRACT, json_extract), so a " +
      "builder without a dialect cannot pick the right form.",
  );
}

/** @internal The text at a JSON path, with SQL NULL for a JSON `null`. */
export function jsonPathText(
  dialect: DialectExpression,
  column: string,
  path: ReadonlyArray<string | number>,
  meta?: ColumnJsonMeta,
): Sql {
  return (
    dialect.jsonText?.(column, path, meta) ??
    dialect.jsonExtract(column, path, true, meta)
  );
}

/**
 * @internal The SQL of an expression passed as an argument: a column becomes
 * its qualified name, a JSON path the text it holds, a query builder a
 * subquery, and a scalar or an aggregate renders itself. `undefined` when `arg`
 * is none of them.
 *
 * All are recognised by their markers rather than by class, so this module
 * imports none of the classes and every expression module can depend on it.
 */
export function renderExpression(
  arg: unknown,
  resolveColumn: ColumnResolver,
  dialect: DialectExpression | undefined,
): Sql | undefined {
  if (arg === null || typeof arg !== "object") return undefined;
  const marked = arg as {
    __isScalarExpression?: unknown;
    __isColumnExpression?: unknown;
    __isAggregateExpression?: unknown;
    __isJsonScalarExpression?: unknown;
    _isJsonPathExpression?: unknown;
    toSql?: unknown;
    getSql?: unknown;
  };
  if (marked.__isScalarExpression === true) {
    return (arg as {
      renderer: (r: ColumnResolver, d?: DialectExpression) => Sql;
    }).renderer(resolveColumn, dialect);
  }
  if (marked.__isColumnExpression === true) {
    return sql`${raw(resolveColumn((arg as { toString(): string }).toString()))}`;
  }
  if (marked.__isAggregateExpression === true || marked.__isJsonScalarExpression === true) {
    return (arg as {
      renderFunction: (r: ColumnResolver, d?: DialectExpression) => Sql;
    }).renderFunction(resolveColumn, dialect);
  }
  if (marked._isJsonPathExpression === true) {
    if (!dialect) throw jsonPathDialectRequired("A JSON path as an operand");
    const { _ref, _path, _meta } = arg as {
      _ref: string;
      _path: ReadonlyArray<string | number>;
      _meta?: ColumnJsonMeta;
    };
    return jsonPathText(dialect, resolveColumn(_ref), _path, _meta);
  }
  if (typeof marked.toSql === "function" && typeof marked.getSql === "function") {
    return sql`(${(arg as { toSql(): Sql }).toSql()})`;
  }
  return undefined;
}

/**
 * @internal Bind a plain value inside an expression, typed by the dialect where
 * the database needs that.
 */
export function bindExpressionValue(
  value: unknown,
  dialect: DialectExpression | undefined,
  typing: ValueTyping,
): Sql {
  // A sql`` fragment is SQL already; only a value is bound.
  const bound = isSqlFragment(value) ? undefined : dialect?.bindValue?.(value, typing);
  return bound ?? sql`${value as any}`;
}

/**
 * @internal Render an argument of a function that takes texts. A number is
 * bound as its text: SQLite binds every number as a float, and would read `1`
 * as `1.0`. Pass `"text"` where the function takes any type, so that nothing
 * gives the value one.
 */
export function renderTextArg(
  arg: unknown,
  resolveColumn: ColumnResolver,
  dialect: DialectExpression | undefined,
  typing: ValueTyping = "inferred",
): Sql {
  const expression = renderExpression(arg, resolveColumn, dialect);
  if (expression) return expression;
  const text = typeof arg === "number" || typeof arg === "bigint" ? String(arg) : arg;
  return bindExpressionValue(text, dialect, typing);
}

/**
 * @internal Render the results of a `CASE`. They give it its type, so when all
 * of them are values of one kind, each value is typed by itself.
 */
export function renderCaseResults(
  results: readonly unknown[],
  resolveColumn: ColumnResolver,
  dialect: DialectExpression | undefined,
): Sql[] {
  const kinds = new Set(
    results.filter((r) => r !== null && r !== undefined).map((r) => valueKind(r)),
  );
  const typing = kinds.size === 1 && !kinds.has("other") ? "own" : "inferred";
  return results.map(
    (r) =>
      renderExpression(r, resolveColumn, dialect) ??
      bindExpressionValue(r, dialect, typing),
  );
}

function valueKind(value: unknown): string {
  if (typeof value === "number" || typeof value === "bigint") return "number";
  if (typeof value === "boolean") return "boolean";
  return value instanceof Date ? "date" : "other";
}

/**
 * @internal Render an argument of an expression helper. An expression
 * renders as in {@link renderExpression}; anything else is a value bound as
 * a parameter — except that with `strings: "column"` a string names a column
 * (`"alias.prop"`) and resolves like one.
 */
export function renderExpressionArg(
  arg: unknown,
  resolveColumn: ColumnResolver,
  dialect: DialectExpression | undefined,
  strings: "value" | "column" = "value",
): Sql {
  const expression = renderExpression(arg, resolveColumn, dialect);
  if (expression) return expression;
  if (strings === "column" && typeof arg === "string") {
    return sql`${raw(resolveColumn(arg))}`;
  }
  return bindExpressionValue(arg, dialect, "inferred");
}
