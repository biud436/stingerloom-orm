/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw } from "../../../utils/sqlTag";
import { Conditions } from "../../Conditions";
import type { ConditionLike } from "../../expressions/ConditionLike";
import { resolveConditionInput } from "../../expressions/conditionInput";
import { columnOperand } from "../../expressions/columnOperand";
import type { DialectExpression } from "../../../dialects/DialectExpression";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import { operatorCondition, valueCondition } from "../condition/operandCondition";
import type { WhereOperator } from "../types";
import { resolveUndefinedOperatorValue } from "../whereArguments";

/**
 * Lightweight builder for collecting WHERE conditions into an isolated group.
 *
 * Used by `andWhereGroup()` / `orWhereGroup()` to create parenthesized
 * condition groups: `(a = 1 AND b = 2) OR (c = 3 AND d = 4)`.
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
export class WhereGroupBuilder<T> {
  private conditions: Sql[] = [];

  constructor(
    private readonly columnResolver: (ref: string) => string,
    private readonly wrapFn: (id: string) => string,
    /**
     * Dialect expression strategy, forwarded so group conditions that
     * contain JSON paths or case-insensitive LIKE get resolved correctly.
     * Optional because some call sites (legacy tests, unit fixtures)
     * construct groups without a live EntityManager.
     */
    private readonly dialectExpression?: DialectExpression,
    /** A value as the column `ref` stores it: what its write transformer makes of it. */
    private readonly toStoredOperand: (ref: string, value: any) => any = (_ref, value) => value,
  ) {}

  where(condition: Sql): this;
  where(condition: ConditionLike): this;
  where(column: keyof T & string, value: any): this;
  where(column: keyof T & string, operator: WhereOperator, value: any): this;
  where(column: string, value: any): this;
  where(column: string, operator: WhereOperator, value: any): this;
  where(
    columnOrCondition: string | Sql | ConditionLike,
    valueOrOperator?: any,
    value?: any,
  ): this {
    if (typeof columnOrCondition !== "string") {
      this.conditions.push(
        resolveConditionInput(
          columnOrCondition,
          "WhereGroupBuilder.where()",
          this.columnResolver,
          this.dialectExpression,
        ),
      );
      return this;
    }
    if (arguments.length === 3 && value === undefined) {
      value = resolveUndefinedOperatorValue("where", columnOrCondition as string, valueOrOperator);
    }
    const col = this.columnResolver(columnOrCondition);
    const stored = (v: any) => this.toStoredOperand(columnOrCondition, v);
    if (value === undefined) {
      this.conditions.push(valueCondition(col, valueOrOperator, stored));
      return this;
    }
    const operator = valueOrOperator as string;
    this.conditions.push(
      operatorCondition(col, operator, value, stored, this.dialectExpression) ??
        sql`${raw(col)} ${raw(operator.trim().toUpperCase())} ${columnOperand(this.columnResolver, columnOrCondition, value)}`,
    );
    return this;
  }

  whereIn(column: string, values: any[]): this {
    const operands = values.map((v) => this.toStoredOperand(column, v));
    this.conditions.push(Conditions.in(this.columnResolver(column), operands));
    return this;
  }

  whereNotIn(column: string, values: any[]): this {
    const operands = values.map((v) => this.toStoredOperand(column, v));
    this.conditions.push(Conditions.notIn(this.columnResolver(column), operands));
    return this;
  }

  whereNull(column: string): this {
    this.conditions.push(Conditions.isNull(this.columnResolver(column)));
    return this;
  }

  whereNotNull(column: string): this {
    this.conditions.push(Conditions.isNotNull(this.columnResolver(column)));
    return this;
  }

  whereBetween(column: string, min: any, max: any): this {
    const [low, high] = [min, max].map((v) => this.toStoredOperand(column, v));
    this.conditions.push(Conditions.between(this.columnResolver(column), low, high));
    return this;
  }

  whereLike(column: string, pattern: string): this {
    this.conditions.push(Conditions.like(this.columnResolver(column), pattern));
    return this;
  }

  /** @internal Build the grouped condition wrapped in parentheses. */
  build(): Sql {
    if (this.conditions.length === 0) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        "WHERE group is empty. Add at least one condition inside the group.",
      );
    }
    if (this.conditions.length === 1) return this.conditions[0];
    return Conditions.and(this.conditions);
  }
}
