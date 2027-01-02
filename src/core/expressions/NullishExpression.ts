/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, join } from "../../utils/sqlTag";
import type { ColumnResolver } from "./ConditionLike";
import type { DialectExpression } from "../../dialects/DialectExpression";
import { ScalarExpression } from "./ScalarExpression";
import {
  AggregateExpression,
  isAggregateExpression,
} from "./AggregateExpression";
import { isJsonPathExpression, jsonPathText } from "./JsonPathExpression";
import { renderExpressionArg } from "./expressionArg";
import { InvalidQueryError } from "../../errors/InvalidQueryError";

/**
 * Inputs accepted by `coalesce()` / `nullif()`. Column and path
 * expressions resolve against the query builder's alias registry;
 * plain values are sent as bound parameters.
 */
export type NullishArg = ScalarExpression | AggregateExpression | unknown;

/**
 * @internal Render any accepted argument into a parameter-safe `Sql`
 * fragment. Keeps the coalesce/nullif builders small and aligns their
 * argument semantics: entity-aware references become qualified column
 * references, JSON paths delegate to the dialect's text extract, and
 * scalars go through standard placeholder binding.
 */
export function renderNullishArg(
  arg: NullishArg,
  resolveColumn: ColumnResolver,
  dialect?: DialectExpression,
): Sql {
  if (isAggregateExpression(arg)) {
    return (arg as AggregateExpression).renderFunction(resolveColumn, dialect);
  }
  if (isJsonPathExpression(arg)) {
    if (!dialect) {
      throw new InvalidQueryError(
        "JsonPathExpression inside coalesce()/nullif() requires a DialectExpression. " +
          "Ensure the query builder was created via EntityManager.createQueryBuilder().",
      );
    }
    const jp = arg as {
      _ref: string;
      _path: ReadonlyArray<string | number>;
      _meta?: import("../../dialects/DialectExpression").ColumnJsonMeta;
    };
    return jsonPathText(dialect, resolveColumn(jp._ref), jp._path, jp._meta);
  }
  return renderExpressionArg(arg, resolveColumn, dialect);
}

/**
 * Build a `COALESCE(a, b, c, …)` scalar expression.
 *
 * Accepts any mix of column references, scalar expressions, aggregates,
 * JSON path extractions, and plain values. The returned
 * {@link ScalarExpression} can be projected with `.as("alias")`,
 * compared with `.eq()` / `.gt()` / etc., and nested inside other
 * scalar expressions.
 *
 * Requires at least two arguments — a single-argument COALESCE is a
 * no-op that SQL engines typically reject.
 *
 * @example
 * ```ts
 * const u = qAlias(User, "u");
 * const display = coalesce(u.nickname, u.name, "anonymous");
 * qb.select([display.as("display_name")]);
 * ```
 */
export function coalesce(...args: NullishArg[]): ScalarExpression {
  if (args.length < 2) {
    throw new InvalidQueryError(
      `coalesce() requires at least 2 arguments, got ${args.length}.`,
      "Pass the value and at least one fallback: coalesce(a, b).",
    );
  }
  const captured = args;
  return new ScalarExpression((resolveColumn, dialect) => {
    const parts = captured.map((a) =>
      renderNullishArg(a, resolveColumn, dialect),
    );
    return sql`COALESCE(${join(parts, ", ")})`;
  });
}

/**
 * Build a `NULLIF(a, b)` scalar expression — returns `NULL` when `a`
 * equals `b`, otherwise `a`. Useful for turning a sentinel value into
 * a real `NULL` (e.g. empty string → missing email).
 *
 * Both arguments accept column references, scalar expressions,
 * aggregates, JSON path extractions, and plain values.
 *
 * @example
 * ```ts
 * const u = qAlias(User, "u");
 * qb.select([nullif(u.email, "").as("email_or_null")]);
 * ```
 */
export function nullif(a: NullishArg, b: NullishArg): ScalarExpression {
  return new ScalarExpression((resolveColumn, dialect) => {
    const left = renderNullishArg(a, resolveColumn, dialect);
    const right = renderNullishArg(b, resolveColumn, dialect);
    return sql`NULLIF(${left}, ${right})`;
  });
}
