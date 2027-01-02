/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { type Sql, raw } from "../../../utils/sqlTag";
import { Conditions } from "../../Conditions";
import type { DialectExpression } from "../../../dialects/DialectExpression";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import type { WhereOperator } from "../types";

/** @internal A value a column is compared with, as the column stores it. */
export type ToStored = (value: any) => any;

/**
 * @internal The condition of `where(column, value)`: `null` is IS NULL and an
 * array an IN list.
 */
export function valueCondition(column: string, value: any, toStored: ToStored): Sql {
  // `col = NULL` is always UNKNOWN.
  if (value === null) return Conditions.isNull(column);
  if (Array.isArray(value)) return Conditions.in(column, value.map(toStored));
  return Conditions.equals(column, toStored(value));
}

/**
 * @internal The condition of `where(column, operator, value)`. Undefined when
 * `operator` is no {@link WhereOperator}. A LIKE pattern is left as written.
 */
export function operatorCondition(
  column: string,
  operator: string,
  value: any,
  toStored: ToStored,
  dialectExpression?: DialectExpression,
): Sql | undefined {
  const listed = () => (Array.isArray(value) ? value : [value]).map(toStored);

  switch (operator.trim().toUpperCase() as WhereOperator) {
    case "=":
      return value === null ? Conditions.isNull(column) : Conditions.equals(column, toStored(value));
    case "!=":
    case "<>":
      return value === null ? Conditions.isNotNull(column) : Conditions.notEquals(column, toStored(value));
    case ">":
      return Conditions.gt(column, toStored(value));
    case ">=":
      return Conditions.gte(column, toStored(value));
    case "<":
      return Conditions.lt(column, toStored(value));
    case "<=":
      return Conditions.lte(column, toStored(value));
    case "LIKE":
      return Conditions.like(column, value);
    case "NOT LIKE":
      return Conditions.notLike(column, value);
    case "ILIKE":
      return dialectExpression ? dialectExpression.ilike(column, value) : sql`${raw(column)} ILIKE ${value}`;
    case "IN":
      return Conditions.in(column, listed());
    case "NOT IN":
      return Conditions.notIn(column, listed());
    case "IS NULL":
      return Conditions.isNull(column);
    case "IS NOT NULL":
      return Conditions.isNotNull(column);
    case "BETWEEN":
      if (Array.isArray(value) && value.length === 2) {
        return Conditions.between(column, toStored(value[0]), toStored(value[1]));
      }
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `BETWEEN operator requires an array of [min, max]. Got: ${typeof value}`,
      );
    default:
      return undefined;
  }
}
