/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";
import type { EntityManager } from "../EntityManager";
import type { ClazzType } from "../../utils/types";
import type { RawQueryBuilder } from "../RawQueryBuilder";
import { RawQueryBuilderFactory } from "../RawQueryBuilderFactory";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { isAggregateExpression, type AggregateExpression } from "../expressions/AggregateExpression";
import { isAliasedExpression, type AliasedExpression } from "../expressions/AliasedExpression";
import type { ColumnResolver } from "../expressions/ConditionLike";
import type { DialectExpression } from "../../dialects/DialectExpression";
import { emInternals, internalState } from "./SelectQueryBuilderCore";
import { SelectQueryBuilderInheritance } from "./SelectQueryBuilderInheritance";

/**
 * @internal Render the projections of `select([...])` into SELECT fragments.
 * Called at build time (`toSql()`), after every JOIN alias has been
 * registered, so projections referencing a later-joined alias resolve to the
 * correct qualified column.
 */
export function renderProjections(
  projections: ReadonlyArray<AliasedExpression | AggregateExpression>,
  resolver: ColumnResolver,
  dialectExpression: DialectExpression | undefined,
  wrap: (name: string) => string,
): Sql[] {
  const fragments: Sql[] = [];
  for (const p of projections) {
    if (isAliasedExpression(p)) {
      fragments.push(sql`${p.renderer(resolver, dialectExpression)} AS ${raw(wrap(p.alias))}`);
    } else if (isAggregateExpression(p)) {
      const alias = p.alias ?? p.getAlias();
      fragments.push(sql`${p.renderFunction(resolver, dialectExpression)} AS ${raw(wrap(alias))}`);
    }
  }
  return fragments;
}

/**
 * What a JOIN reads: its derived table under the join's alias, or its table.
 *
 * @internal
 */
export function joinTarget(
  em: EntityManager,
  j: { table: string; alias: string; source?: Sql },
): string | Sql {
  return j.source
    ? sql`(${j.source}) AS ${raw(em.wrap(j.alias))}`
    : em.wrapTable(j.table);
}

/**
 * The rendering of `SelectQueryBuilder`: the SQL its state builds, with the
 * predicates a query always carries (soft delete, tenant, the scope of each
 * JOIN) added at render time.
 *
 * @internal
 */
export abstract class SelectQueryBuilderRendering<T> extends SelectQueryBuilderInheritance<T> {
  /**
   * Build the final SQL query. Returns a `Sql` object (sql-template-tag).
   */
  toSql(): Sql {
    const tableName = this.resolveTableName();
    const qb = RawQueryBuilderFactory.create() as RawQueryBuilder;

    // Database type
    const internals = emInternals(this.em)._ctx;
    if (internals.isMySqlFamily()) qb.setDatabaseType("mysql");
    else if (internals.isSqlite?.()) qb.setDatabaseType("sqlite");
    else qb.setDatabaseType("postgresql");

    // SELECT — inheritance-aware
    if (this.aliasedProjections !== null) {
      // Aliased-expression projection (may carry bound params for JSON
      // extract); bypass the string-based select() path to keep values
      // attached to their placeholders. Resolved here (not at select() call
      // time) so projections may reference JOIN aliases registered later.
      qb.selectFragments(
        renderProjections(
          this.aliasedProjections,
          internalState(this).columnResolver,
          this.dialectExpression,
          (name) => this.em.wrap(name),
        ),
        this.distinct,
      );
    } else if (this.selectColumns === "*") {
      // TPT child: use explicit column list from both tables
      if (this.tptSelectColumns) {
        const cols = this.tptSelectColumns.map((column) => column.ref);
        if (this.distinct) {
          qb.selectDistinct(cols);
        } else {
          qb.select(cols);
        }
      } else {
        const allCols = `${this.em.wrap(this.alias)}.*`;
        // TPT polymorphic: append child own columns with prefix aliases
        if (this.tptPolymorphicSelectColumns?.length) {
          const cols = [allCols, ...this.tptPolymorphicSelectColumns];
          if (this.distinct) {
            qb.selectDistinct(cols);
          } else {
            qb.select(cols);
          }
        } else {
          if (this.distinct) {
            qb.selectDistinct([allCols]);
          } else {
            qb.select([allCols]);
          }
        }
      }
    } else {
      // TPT polymorphic: append child columns to user-specified columns
      const cols = this.tptPolymorphicSelectColumns?.length
        ? [...(this.selectColumns as string[]), ...this.tptPolymorphicSelectColumns]
        : this.selectColumns as string[];
      if (this.distinct) {
        qb.selectDistinct(cols);
      } else {
        qb.select(cols);
      }
    }

    // Parameterized SELECT expressions (withCount, addSelectSubquery)
    for (const expr of this.selectExpressions) {
      qb.addSelectExpression(expr);
    }

    // FROM — TPC polymorphic uses UNION ALL subquery
    if (this.tpcFromSql) {
      qb.from(sql`(${this.tpcFromSql})`, `AS ${this.em.wrap(this.alias)}`);
    } else {
      const fromExpr = `${this.em.wrapTable(tableName)} AS ${this.em.wrap(this.alias)}`;
      if (this.indexHints.length > 0 && internals.isMySqlFamily()) {
        const hints = this.indexHints
          .map((h) => `${h.type} INDEX (${this.em.wrap(h.indexName)})`)
          .join(" ");
        qb.from(`${fromExpr} ${hints}`);
      } else {
        qb.from(fromExpr);
      }
    }

    // JOINs
    for (const j of this.joinClauses) {
      qb.join(
        j.type,
        joinTarget(this.em, j),
        this.em.wrap(j.alias),
        this.scopedJoinCondition(j),
      );
    }

    // Soft delete auto-filter (use local copy to avoid mutating shared state)
    const effectiveWhere = [...this.whereClauses];
    const resolver = emInternals(this.em).resolver;
    if (resolver) {
      const deletedAtColumn = resolver.getDeletedAtColumn(this.entity);
      if (deletedAtColumn && !this.withDeletedFlag) {
        effectiveWhere.push(Conditions.isNull(this.col(deletedAtColumn)));
      }
    }

    // Tenant scoping under the "tenant_column" strategy. Qualify by the
    // main-table alias so the predicate works in the presence of JOINs.
    this.appendTenantPredicate(effectiveWhere, this.entity, this.alias);

    // WHERE
    qb.where(effectiveWhere);

    // GROUP BY
    if (this.groupByCols.length > 0) {
      qb.groupBy(this.groupByKeys());
    }

    // HAVING
    if (this.havingClauses.length > 0) {
      qb.having(this.havingClauses);
    }

    // ORDER BY
    if (this.orderByClauses.length > 0) {
      const orderFragment = this.renderOrderBy(internals.isMySqlFamily());
      qb.appendSql(orderFragment);
    }

    // LIMIT / OFFSET
    if (this.offsetValue !== undefined && this.limitValue !== undefined) {
      qb.limit([this.offsetValue, this.limitValue as number]);
    } else if (this.limitValue !== undefined) {
      qb.limit(this.limitValue as number);
    } else if (this.offsetValue !== undefined) {
      if (internals.isMySqlFamily()) {
        // MySQL requires LIMIT with OFFSET; use Number.MAX_SAFE_INTEGER
        qb.limit([this.offsetValue, Number.MAX_SAFE_INTEGER]);
      } else {
        qb.offset(this.offsetValue);
      }
    }

    // LOCK
    if (this.lockClause) {
      qb.appendSql(raw(this.lockClause));
    }

    // Extra segments
    for (const seg of this.extraSegments) {
      qb.appendSql(seg);
    }

    const built = qb.build();

    // pg_hint_plan: prepend /*+ ... */ before SELECT
    if (this.pgHints.length > 0) {
      const hintComment = `/*+ ${this.pgHints.join(" ")} */ `;
      return sql`${raw(hintComment)}${built}`;
    }

    return built;
  }

  /**
   * Get the raw SQL text and parameters (for debugging).
   */
  getSql(): { text: string; values: any[] } {
    const built = this.toSql();
    return { text: built.sql, values: built.values };
  }

  /**
   * Return the query as a Sql subquery with an alias (for use in FROM/JOIN).
   */
  asSubquery(alias: string): Sql {
    const built = this.toSql();
    return sql`(${built}) AS ${raw(this.em.wrap(alias))}`;
  }

  /**
   * Return a JOIN's ON condition with the predicates the joined side always
   * carries: for a relation join, the joined entity's soft-delete filter
   * (unless `withDeleted()`), and for every entity-aware join the subtype
   * predicate of a SINGLE_TABLE child — its table holds every sibling's rows
   * too — and the tenant predicate when the entity is tenant-scoped. They go
   * in the ON clause, not WHERE, so a filtered-out target of a LEFT JOIN
   * hydrates as null instead of dropping the root row — the same shape
   * `find()` gives an eager relation. Called at render time — never at
   * join-declaration time — so the tenant predicate binds the tenant active
   * when the query EXECUTES, and `withDeleted()` may be called after the
   * join.
   */
  protected scopedJoinCondition(j: {
    condition: Sql;
    alias: string;
    joinedEntity?: ClazzType<any>;
    relationJoin?: boolean;
  }): Sql {
    if (!j.joinedEntity) return j.condition;
    const joinPredicates: Sql[] = [];
    if (j.relationJoin) {
      this.appendSoftDeletePredicate(joinPredicates, j.joinedEntity, j.alias);
    }
    const subtype = emInternals(this.em)._ctx
      ?.getInheritanceResolver?.()
      ?.getSingleTableChildDiscriminator(j.joinedEntity);
    if (subtype) {
      joinPredicates.push(
        Conditions.equals(
          `${this.em.wrap(j.alias)}.${this.em.wrap(subtype.columnName)}`,
          subtype.value,
        ),
      );
    }
    this.appendTenantPredicate(joinPredicates, j.joinedEntity, j.alias);
    if (joinPredicates.length === 0) return j.condition;
    return sql`${j.condition} AND ${join(joinPredicates, " AND ")}`;
  }

  /**
   * @internal Render the accumulated ORDER BY list as a single SQL fragment.
   *
   * Handles two cross-dialect concerns:
   * - NULLS FIRST / NULLS LAST: native on PostgreSQL & SQLite (≥3.30),
   *   emulated on MySQL via `col IS NULL` ordering prefix.
   * - Aggregate-as-order-target: `isRaw` entries already contain a rendered
   *   SQL fragment (e.g. `COUNT("u"."id")`) and bypass identifier wrapping.
   */
  protected renderOrderBy(isMySqlFamily: boolean): Sql {
    const parts: Sql[] = this.orderByClauses.map((entry) => {
      const dir = entry.direction;
      if (dir !== "ASC" && dir !== "DESC") {
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `Invalid ORDER BY direction: ${dir}`,
        );
      }
      // `column` may be a string (pre-resolved identifier or fragment) or a
      // parameterized `Sql` (ScalarExpression-sourced — bindings preserved).
      const colSql: Sql =
        typeof entry.column === "string" ? sql`${raw(entry.column)}` : entry.column;

      if (!entry.nulls) {
        return sql`${colSql} ${raw(dir)}`;
      }

      if (isMySqlFamily) {
        // MySQL has no NULLS FIRST/LAST keyword. Default ordering already
        // places NULLs first on ASC, last on DESC; flip it when the user
        // asks for the opposite by prefixing with `(col IS NULL) <dir>`.
        const defaultNullsFirst = dir === "ASC";
        const wantNullsFirst = entry.nulls === "FIRST";
        if (defaultNullsFirst === wantNullsFirst) {
          return sql`${colSql} ${raw(dir)}`;
        }
        // To float NULLs to the opposite side: order by (col IS NULL) first.
        // IS NULL → 1 (NULL rows), else 0; sorting DESC surfaces NULLs first.
        const nullPriority = wantNullsFirst ? "DESC" : "ASC";
        return sql`${colSql} IS NULL ${raw(nullPriority)}, ${colSql} ${raw(dir)}`;
      }

      // Postgres / SQLite: native NULLS clause.
      return sql`${colSql} ${raw(dir)} NULLS ${raw(entry.nulls)}`;
    });

    return sql`ORDER BY ${join(parts, ", ")}`;
  }
}
