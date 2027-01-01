/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join, type RawValue } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";
import { requestedRelationNames } from "../RelationTree";
import type { RowShape } from "../SingleTableRows";
import { ClazzType } from "../../utils/types";
import { RawQueryBuilder } from "../RawQueryBuilder";
import { RawQueryBuilderFactory } from "../RawQueryBuilderFactory";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { EntityNotFoundError } from "../../errors/EntityNotFoundError";
import { ResultTransformerFactory } from "../ResultTransformerFactory";
import { CompiledQuery } from "../CompiledQuery";
import type { QueryCachePolicy } from "../cache/QueryResultCache";
import {
  normalizePage,
  normalizePageSize,
  type PagePaginationResult,
} from "../PagePagination";
import {
  decodeCursorKey,
  type CursorPaginationOption,
  type CursorPaginationResult,
} from "../CursorPagination";
import {
  buildKeysetOrderBy,
  buildKeysetPredicate,
  cursorFitsKeyset,
  encodeNextCursor,
  keyReadColumns,
  planKeyReads,
  sliceCursorPage,
  withoutKeyReads,
  type KeysetPlan,
} from "../entity-manager/CursorKeyset";
import { compositeKeyOf } from "../entity-manager/CompositeKey";
import { KEY_AS_IS, keyColumnTypes, keyExpressionFor } from "../entity-manager/CursorKeyReads";
import { coerceRows, type RawResultOptions } from "../RawValueCoercion";
import { COLUMN_TOKEN } from "../../decorators/Column";
import { polymorphicRowClassifier, unionRowClassifier } from "../PolymorphicRows";
import { tpcDiscriminatorColumn } from "../TpcUnionSource";
import { joinedRootKeys, joinedSubclassColumns } from "../JoinedChildSource";
import { Logger } from "../../utils/Logger";
import { aggregateToNumber } from "../BigintColumnTransformer";
import { ExplainResult } from "../ExplainResult";
import { ExplainQueryHandler } from "../ExplainQueryHandler";
import { InvalidQueryError } from "../../errors/InvalidQueryError";
import type { ColumnMetadata } from "../../scanner/ColumnScanner";
import type { RelationMetadataResolver } from "../RelationMetadataResolver";
import { runInternalQuery } from "../entity-manager/internal-query";
import {
  emInternals,
  internalState,
  type ColumnOf,
} from "./SelectQueryBuilderCore";
import { joinedSourceContext, readColumns } from "./SelectQueryBuilderRelationJoins";
import { setNotFound } from "../LazyLoader";
import {
  SelectQueryBuilderRendering,
  joinTarget,
  renderProjections,
} from "./SelectQueryBuilderRendering";
import type { SelectQueryBuilder } from "../SelectQueryBuilder";

const AGGREGATE_CALL =
  /\b(?:count|sum|avg|min|max|total|every|any_value|bool_(?:and|or)|bit_(?:and|or|xor)|std|stddev\w*|var(?:iance|_pop|_samp)|group_concat|json_(?:arrayagg|objectagg|group_array|group_object)|\w+_agg|percentile_(?:cont|disc))\s*\(/i;

/**
 * Does this SELECT item make a query without GROUP BY return one row? A
 * scalar subquery and a window function aggregate too, but keep the rows.
 */
function isUngroupedAggregate(item: string): boolean {
  return AGGREGATE_CALL.test(withoutSubqueries(item)) && !/\bOVER\s*\(/i.test(item);
}

/** `item` with every parenthesized `SELECT` taken out. */
function withoutSubqueries(item: string): string {
  const start = item.search(/\(\s*SELECT\b/i);
  if (start < 0) return item;
  let depth = 0;
  for (let i = start; i < item.length; i++) {
    if (item[i] === "(") depth++;
    else if (item[i] === ")" && --depth === 0) {
      return item.slice(0, start) + withoutSubqueries(item.slice(i + 1));
    }
  }
  return item.slice(0, start);
}

/**
 * The terminal methods of `SelectQueryBuilder`: running the query and
 * returning its rows as entities, partial objects, raw rows, pages, a cursor
 * page, a stream, a count or an aggregate.
 *
 * @internal
 */
export abstract class SelectQueryBuilderExecution<
  T,
  TResult,
  TRaw = Record<string, unknown>,
> extends SelectQueryBuilderRendering<T> {
  /**
   * Create a shallow clone of this query builder.
   * Useful for building variations of the same base query.
   */
  abstract clone(): SelectQueryBuilder<T, TResult, TRaw>;

  // ── EXECUTION: Safe (class instances) ───────────────────

  /**
   * Execute the query and return class instances.
   *
   * Always deserializes rows into actual entity instances via
   * `class-transformer`, so `instanceof`, class methods, lifecycle hooks,
   * and `em.save()` all work correctly.
   *
   * When `select()` is used with specific columns, validates that all
   * required (non-nullable) columns are included. Throws `OrmError` with
   * `MISSING_REQUIRED_COLUMNS` if a required column is omitted.
   *
   * For plain-object projections without validation, use `getPartialMany()`.
   * For completely untyped results, use `getRawMany()`.
   */
  /**
   * Opt into query result caching for this builder's terminals (`getMany`,
   * `getOne`, `getRawMany`, `getPartialMany`, `getCount`, aggregate scalars,
   * `exists`).
   *
   * - `true` (default) → connection-level default TTL
   * - `number`         → TTL in milliseconds
   * - `{ ttl, tag }`   → TTL override plus a user tag for manual
   *   invalidation via `em.queryCache?.invalidate(tag)`
   *
   * Cached entries are invalidated by writes issued through the same
   * EntityManager against the root entity or any registered entity whose
   * table the statement names: in a join, a subquery or a raw fragment. A
   * table no entity maps is bounded by the TTL only — pass a `tag` to
   * invalidate those entries by hand. Locking queries
   * (`FOR UPDATE`) and reads inside an active transaction always bypass the
   * cache. See `FindOption.cache` for the full semantics.
   *
   * @example
   * ```ts
   * const rows = await em.createQueryBuilder(Product, "p")
   *   .where("featured", true)
   *   .cache(30_000)
   *   .getMany();
   * ```
   */
  cache(option: boolean | number | { ttl?: number; tag?: string } = true): this {
    this.cacheOption = option;
    return this;
  }

  /**
   * @internal Dispatch a built SELECT through the query result cache when
   * this builder opted in via {@link cache}; plain `em.query` otherwise.
   */
  protected async execQuery<TRow = any>(built: Sql): Promise<TRow[]> {
    const policy = this.resolveCachePolicy();
    const run = () => runInternalQuery(() => this.em.query<TRow>(built));
    if (!policy) return run();
    return policy.fetchRows(built, run);
  }

  private resolveCachePolicy(): QueryCachePolicy | undefined {
    if (!this.cacheOption || this.lockClause) return undefined;
    // Partial EM doubles in unit tests may omit any internals member.
    const cacheManager = emInternals(this.em)._ctx?.getQueryCache?.();
    if (!cacheManager) return undefined;
    const joined = this.joinedSelections
      .map((s) => s.entity)
      .filter((e): e is ClazzType<any> => !!e);
    return cacheManager.policyForBuilder(this.entity, joined, this.cacheOption);
  }

  async getMany(): Promise<TResult[]> {
    this.validateRequiredColumns();

    // Two-phase root pagination: when a to-many *AndSelect join is combined
    // with LIMIT/OFFSET, the window would otherwise apply to the JOIN-
    // multiplied rows and silently truncate a root's children at the page
    // boundary. Resolve the page of distinct roots first, then hydrate them
    // fully (see fetchRootPage). Falls back to the single-phase path (with a
    // debug warning) when the root PK is unresolvable.
    if (
      this.hasToManyJoinedSelection() &&
      (this.limitValue !== undefined || this.offsetValue !== undefined)
    ) {
      const pkCols = this.resolveRootPkColumns();
      if (pkCols.length > 0) {
        return (await this.fetchRootPage(pkCols, "entity")).rows;
      }
      this.warnUnresolvableRootPage();
    }

    return this.hydrateRows(await this.execQuery<any>(this.toSql()));
  }

  /**
   * @internal The entities `rows`, read by {@link toSql}, stand for:
   * validated, with `afterLoad` fired for each.
   */
  private async hydrateRows(rows: any[]): Promise<TResult[]> {
    let entities: TResult[];

    if (this.joinedSelections.length > 0) {
      // #370: *AndSelect joins — split alias-prefixed columns per join,
      // hydrate them into the relation property, and dedupe/group roots.
      entities = this.applyValidation(this.transformJoinedEntityRows(rows));
    } else if (
      // Polymorphic deserialization: instantiate correct subclass per row
      this.isPolymorphicQuery &&
      this.discriminatorMap?.size &&
      this.inheritanceStrategy === "JOINED" &&
      this.tptChildPrefixMap
    ) {
      entities = this.applyValidation(this.deserializeTPTPolymorphic(rows));
    } else if (this.isPolymorphicQuery && this.discriminatorMap?.size) {
      entities = this.applyValidation(this.deserializePolymorphic(rows));
    } else {
      // Run rows through ResultTransformer so that NamingStrategy reverse-
      // mapping (e.g. SnakeNamingStrategy: `issue_counter` → `issueCounter`)
      // and column transformers fire. Calling the deserializer directly here
      // skipped both, so qAlias-driven queries returned entities with the raw
      // DB column names — `(project.issueCounter ?? 0) + 1` then always
      // collapsed to `1` because the property was actually `issue_counter`.
      const transformer = ResultTransformerFactory.create();
      entities = this.applyValidation(
        transformer.toEntities(this.entity, { results: this.shapeRows(rows) }),
      );
    }

    // #371: afterLoad parity with find/findOne — entity-typed reads fire
    // subscribers; raw/partial reads stay raw.
    await this.notifyAfterLoad(entities);
    return entities;
  }

  /**
   * #371: fire `afterLoad` subscribers for entity results, mirroring the
   * find/findOne paths. No-op when the EntityManager does not expose the
   * hook (plain mocks) or there are no entities.
   */
  protected async notifyAfterLoad(entities: TResult[]): Promise<void> {
    if (!entities?.length) return;
    const emit = emInternals(this.em).emitAfterLoad;
    if (typeof emit !== "function") return;
    await emit.call(this.em, this.entity, entities);
  }

  /**
   * #370: entity transformation for *AndSelect queries.
   *
   * Each row is partitioned by alias prefix (longest prefix first, so
   * overlapping aliases split deterministically): `${rootAlias}_*` columns
   * (when the root `*` was expanded) plus unmatched keys form the root row;
   * `${joinAlias}_*` columns form one sub-row per joined selection. Roots
   * are deduped by PK so OneToMany joins group into arrays instead of
   * duplicating the root entity; LEFT JOIN misses become `null` (to-one)
   * or are skipped (to-many).
   *
   * A polymorphic root instantiates each root row as the subclass its
   * discriminator names. An STI / TPC one dedupes by PK and discriminator
   * together — the concrete tables of a TPC hierarchy number their PKs
   * independently.
   */
  protected transformJoinedEntityRows(rows: any[]): TResult[] {
    const transformer = ResultTransformerFactory.create();
    const resolver = emInternals(this.em).resolver;
    const rootMeta = resolver?.resolveEntityMetadata?.(this.entity);
    const pkNamesOf = (entity: ClazzType<any>): string[] => {
      const meta = resolver?.resolveEntityMetadata?.(entity);
      return (meta?.columns ?? [])
        .filter((c: ColumnMetadata) => c.options?.primary)
        .map((c: ColumnMetadata) => c.name);
    };
    const rootPkCols = rootMeta ? pkNamesOf(this.entity) : [];
    const joinedPkCols = new Map<string, string[]>();
    const hierarchy = joinedSourceContext(this.em);
    const { unionAliases } = internalState(this);
    for (const sel of this.joinedSelections) {
      const key = pkNamesOf(sel.entity);
      if (hierarchy && key.length > 0 && unionAliases.has(sel.alias)) {
        key.push(tpcDiscriminatorColumn(hierarchy.inheritanceResolver, sel.entity));
      }
      joinedPkCols.set(sel.alias, key);
    }

    // Longest-prefix-first matching keeps overlapping aliases unambiguous
    // (e.g. join aliases `user` and `user_profile`).
    const prefixes: Array<{ prefix: string; alias: string | null }> =
      this.joinedSelections.map((s) => ({ prefix: `${s.alias}_`, alias: s.alias }));
    // Once a select() replaced the list, the root's columns come back under
    // their own names, and one may start like a join's: `shop_id` next to
    // the alias `shop`. The caller may also have written the prefixed names.
    const { selectedJoins } = internalState(this);
    const rootKeys = this.joinedSelections.every((sel) => selectedJoins.has(sel.alias))
      ? undefined
      : new Set(this.rootColumnNames());
    if (this.rootSelectExpanded || rootKeys) {
      prefixes.push({ prefix: `${this.alias}_`, alias: null });
    }
    prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
    const isPrefixed = (key: string, prefix: string, alias: string | null): boolean => {
      if (!key.startsWith(prefix)) return false;
      if (alias === null) {
        return this.rootSelectExpanded || (!rootKeys!.has(key) && rootKeys!.has(key.substring(prefix.length)));
      }
      return selectedJoins.has(alias) || !rootKeys!.has(key);
    };

    const toEntity = (entity: ClazzType<any>, row: any) =>
      transformer.toEntity(entity, { results: [row], fields: [] } as any);
    // A join of a hierarchy's root builds each row as the subclass its
    // discriminator names, holding that class's columns, as find() does.
    const classifiers = new Map(
      this.joinedSelections.map((sel) => [
        sel.alias,
        hierarchy &&
          (unionAliases.has(sel.alias) ? unionRowClassifier : polymorphicRowClassifier)(hierarchy, sel.entity),
      ]),
    );
    const joinedRootClassifier =
      hierarchy && this.tptPolymorphicSelectColumns ? polymorphicRowClassifier(hierarchy, this.entity) : undefined;
    const toJoinedEntity = (sel: { alias: string; entity: ClazzType<any> }, row: any) => {
      const classify = classifiers.get(sel.alias);
      if (!classify) return toEntity(sel.entity, row);
      const classified = classify(row);
      return toEntity(classified.entityClass, classified.row);
    };
    const isAllNull = (row: any) =>
      !row || Object.values(row).every((v) => v === null || v === undefined);
    const pkKeyOf = (pkCols: string[], row: any): string | null =>
      pkCols.length === 0 ? null : (compositeKeyOf(pkCols.map((c) => row?.[c])) ?? null);

    const polymorphic =
      internalState(this).polymorphicRootColumns && this.discriminatorMap?.size
        ? { column: this.discriminatorColumnName!, map: this.discriminatorMap }
        : undefined;
    const rowShape = this.rowShape();
    const tpcRowPruner = internalState(this).tpcRowPruner;

    const ordered: any[] = [];
    const rootsByKey = new Map<string, any>();
    // Cross-row instance registry: `${parentKey}/${alias}[:${childPk}]` →
    // hydrated entity. Lets deeper joins attach to the same instance the
    // earlier row created (OneToMany grouping, nested *AndSelect chains).
    const instanceRegistry = new Map<string, any>();
    let syntheticRootSeq = 0;

    for (const row of rows) {
      // 1. Partition the row by alias prefix.
      const parts = new Map<string | null, any>();
      for (const key of Object.keys(row)) {
        let target: string | null | undefined;
        let stripped = key;
        for (const { prefix, alias } of prefixes) {
          if (isPrefixed(key, prefix, alias)) {
            target = alias;
            stripped = key.substring(prefix.length);
            break;
          }
        }
        if (target === undefined) {
          // Unmatched key — root column (explicit select / extra expressions)
          target = null;
        }
        let part = parts.get(target ?? null);
        if (!part) {
          part = {};
          parts.set(target ?? null, part);
        }
        part[stripped] = row[key];
      }

      // 2. Dedup the root by PK; synthesize a unique key when unavailable.
      let rootRow = parts.get(null) ?? {};
      let rootClass: ClazzType<any> = this.entity;
      let rootPkKey = pkKeyOf(rootPkCols, rootRow);
      if (polymorphic) {
        const discValue = rootRow[polymorphic.column];
        rootClass =
          (discValue != null ? polymorphic.map.get(String(discValue)) : undefined) ??
          this.entity;
        if (rootPkKey !== null) rootPkKey = `${rootPkKey}${String(discValue)}`;
        if (tpcRowPruner) rootRow = tpcRowPruner([rootRow])[0];
      }
      if (joinedRootClassifier) ({ entityClass: rootClass, row: rootRow } = joinedRootClassifier(rootRow));
      if (rowShape) rootRow = rowShape(rootClass, rootRow);
      const rootKey = rootPkKey ?? `row:${syntheticRootSeq++}`;
      let rootInst = rootsByKey.get(rootKey);
      if (!rootInst) {
        rootInst = toEntity(rootClass, rootRow);
        rootsByKey.set(rootKey, rootInst);
        ordered.push(rootInst);
      }

      // 3. Hydrate joined selections, attaching each to its parent.
      const aliasInstances = new Map<string, any>([[this.alias, rootInst]]);
      const aliasKeys = new Map<string, string>([[this.alias, rootKey]]);

      for (const sel of this.joinedSelections) {
        const parentInst = aliasInstances.get(sel.sourceAlias);
        const parentKey = aliasKeys.get(sel.sourceAlias);
        if (!parentInst || !sel.property) continue;

        const subRow = parts.get(sel.alias);
        // A select() after the join dropped its columns: the relation was not
        // read, which is not the same as a LEFT JOIN that matched nothing.
        if (!subRow) continue;
        if (sel.kind === "one-to-many") {
          if (!Array.isArray(parentInst[sel.property])) {
            parentInst[sel.property] = [];
          }
          if (isAllNull(subRow)) continue;
          const childPk = pkKeyOf(joinedPkCols.get(sel.alias) ?? [], subRow);
          const childKey = `${parentKey}/${sel.alias}:${childPk ?? `${ordered.length}:${parentInst[sel.property].length}`}`;
          let childInst = instanceRegistry.get(childKey);
          if (!childInst) {
            childInst = toJoinedEntity(sel, subRow);
            instanceRegistry.set(childKey, childInst);
            parentInst[sel.property].push(childInst);
          }
          aliasInstances.set(sel.alias, childInst);
          aliasKeys.set(sel.alias, childKey);
        } else {
          if (isAllNull(subRow)) {
            if (parentInst[sel.property] === undefined) setNotFound(parentInst, sel.property);
            continue;
          }
          const childKey = `${parentKey}/${sel.alias}`;
          let childInst = instanceRegistry.get(childKey);
          if (!childInst) {
            childInst = toJoinedEntity(sel, subRow);
            instanceRegistry.set(childKey, childInst);
          }
          parentInst[sel.property] = childInst;
          aliasInstances.set(sel.alias, childInst);
          aliasKeys.set(sel.alias, childKey);
        }
      }
    }

    return ordered as TResult[];
  }

  /**
   * Compile this query once so subsequent executions skip SQL assembly.
   *
   * Use `p("name")` to mark runtime parameter slots in `.where()`, `.limit()`,
   * etc. Calling `.prepare()` freezes the current builder state: later
   * mutations do not affect the returned `CompiledQuery`.
   *
   * @example
   * ```ts
   * const q = em.createQueryBuilder(User, "u")
   *   .where(sql`u.id = ${p("id")}`)
   *   .prepare<{ id: number }>();
   *
   * await q.executeOne({ id: 42 });
   * await q.executeOne({ id: 77 });   // no rebuild
   * ```
   */
  prepare<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQuery<TResult, P> {
    this.validateRequiredColumns();
    const built = this.toSql();

    const entity = this.entity;
    const isPoly = this.isPolymorphicQuery;
    const discMap = this.discriminatorMap;
    const strategy = this.inheritanceStrategy;
    const tptMap = this.tptChildPrefixMap;
    const hasJoinedSelections = this.joinedSelections.length > 0;
    // The rows are read by the state the statement was built from.
    const frozen = this.clone() as unknown as this;
    const deserializePoly = frozen.deserializePolymorphic.bind(frozen);
    const deserializeTPT = frozen.deserializeTPTPolymorphic.bind(frozen);
    const transformJoined = frozen.transformJoinedEntityRows.bind(frozen);
    const applyVal = frozen.applyValidation.bind(frozen);
    const shapeRows = frozen.shapeRows.bind(frozen);

    const deserialize = (rows: any[]): TResult[] => {
      if (hasJoinedSelections) {
        // Mirror getMany(): *AndSelect joins hydrate alias-prefixed columns
        // into relation properties and dedupe/group roots.
        return applyVal(transformJoined(rows));
      }
      if (isPoly && discMap?.size && strategy === "JOINED" && tptMap) {
        return applyVal(deserializeTPT(rows));
      }
      if (isPoly && discMap?.size) {
        return applyVal(deserializePoly(rows));
      }
      // Mirror getMany(): run rows through ResultTransformer so NamingStrategy
      // reverse-mapping (e.g. `issue_counter` → `issueCounter`) and column
      // transformers (boolean 0/1 → bool, JSON parse, custom `from()`) fire.
      // Calling the deserializer directly here skipped both, so prepared
      // queries leaked raw DB column names and untransformed values.
      const transformer = ResultTransformerFactory.create();
      return applyVal(transformer.toEntities(entity, { results: shapeRows(rows) }));
    };

    return new CompiledQuery<TResult, P>(
      built.strings,
      built.values,
      (sql) => runInternalQuery(() => this.em.query<any>(sql)),
      deserialize,
    );
  }

  /**
   * Compile a partial-projection query (no class deserialization).
   * Mirrors `getPartialMany()` — returns plain objects shaped by `select()`.
   */
  preparePartial<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQuery<TResult, P> {
    const built = this.toSql();
    const frozen = this.clone() as unknown as this;
    const applyVal = frozen.applyValidation.bind(frozen);
    return new CompiledQuery<TResult, P>(
      built.strings,
      built.values,
      (sql) => runInternalQuery(() => this.em.query<any>(sql)),
      (rows) => applyVal(rows) as unknown as TResult[],
    );
  }

  /**
   * Execute the query and return a single class instance or null.
   * Automatically adds LIMIT 1 if not already set.
   */
  async getOne(): Promise<TResult | null> {
    if (this.limitValue === undefined) {
      this.limitValue = 1;
    }
    const results = await this.getMany();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute the query and return a single class instance.
   * Throws EntityNotFoundError if no result is found.
   */
  async getOneOrFail(): Promise<TResult> {
    const result = await this.getOne();
    if (result === null) {
      throw new EntityNotFoundError(this.entity.name);
    }
    return result;
  }

  /**
   * Execute the query and return both the page of class instances and the
   * total row count — the query-builder counterpart to
   * `EntityManager.findAndCount()`. `rows` is exactly what {@link getMany}
   * returns (respecting LIMIT/OFFSET) while `total` is exactly what
   * {@link getCount} returns (ignoring LIMIT/OFFSET but still honoring
   * WHERE / JOIN / soft-delete / tenant scoping via {@link applyCountSource}).
   *
   * The two queries run sequentially rather than via `Promise.all`, mirroring
   * {@link paginate}: SQLite has a single connection and cannot hold two
   * concurrent transactions, so parallel reads would throw "cannot start a
   * transaction within a transaction" there.
   */
  async getManyAndCount(): Promise<[TResult[], number]> {
    const results = await this.getMany();
    const count = await this.getCount();
    return [results, count];
  }

  /**
   * Execute the query (via {@link getMany}) and index every row into a `Map`
   * keyed by the value of `keyColumn`, giving O(1) lookup by that column —
   * the query-builder counterpart to Laravel's `keyBy()`.
   *
   * This is a terminal like {@link getMany}, so it inherits everything the
   * built query already carries — WHERE / JOIN / ORDER BY / LIMIT / OFFSET,
   * the soft-delete auto-filter and tenant scoping — for free; it merely
   * re-indexes the rows `getMany()` returns and never issues its own SQL.
   *
   * **Last-wins on duplicate keys:** when two rows share the same `keyColumn`
   * value, the later row (in result order) overwrites the earlier one, so the
   * Map holds at most one row per key. Use a unique column (e.g. the primary
   * key) when a strict 1:1 mapping is required.
   *
   * The Map value is the element type of `getMany()` (`TResult`) and the key
   * is typed as `T[K]` — the column's value type on the entity. `K` is
   * constrained to a real column of `T` the same way {@link getSum} /
   * `select()` constrain their column argument, so a typo is a compile error.
   *
   * @example
   * ```ts
   * const byId = await em
   *   .createQueryBuilder(User, "u")
   *   .where("u.status", "active")
   *   .getMap("id");
   * byId.get(5); // the active User with id 5, or undefined
   * ```
   */
  async getMap<K extends ColumnOf<T>>(
    keyColumn: K,
  ): Promise<Map<T[K], TResult>> {
    const rows = await this.getMany();
    const map = new Map<T[K], TResult>();
    for (const row of rows) {
      // `row` is a TResult (possibly a `select()` projection of T); the key
      // column is always a column of T, so read it through a T view. No SQL
      // is issued here — getMany() already executed the query.
      const key = (row as unknown as T)[keyColumn];
      map.set(key, row);
    }
    return map;
  }

  /**
   * Execute the query (via {@link getMany}) and return a flat array of just
   * `column`'s value from every row, preserving result order — the
   * query-builder counterpart to Laravel's `pluck()`. Handy for collecting a
   * single column (e.g. a list of ids to feed a later `IN (...)`).
   *
   * Like {@link getMap} this is a terminal that delegates to {@link getMany},
   * so WHERE / JOIN / ORDER BY / LIMIT / soft-delete / tenant scoping all
   * apply and no additional SQL is built. Each element is typed as the
   * column's value type (`T[K]`), with `K` constrained to a real column of
   * `T`, so an empty result set yields `[]`.
   *
   * @example
   * ```ts
   * const ids = await em
   *   .createQueryBuilder(User, "u")
   *   .where("u.status", "active")
   *   .pluck("id"); // number[]
   * ```
   */
  async pluck<K extends ColumnOf<T>>(column: K): Promise<Array<T[K]>> {
    const rows = await this.getMany();
    // `column` is a column of T; read it through a T view of each TResult row.
    return rows.map((row) => (row as unknown as T)[column]);
  }

  /**
   * Execute the query as an offset-based page and return the page data
   * together with pagination metadata (`total`, `totalPages`,
   * `hasNextPage`, `hasPreviousPage`).
   *
   * This is the query-builder counterpart to `EntityManager.findWithPage()`
   * — use it when the query was assembled through the builder (joins,
   * `qAlias` conditions, subqueries, …) instead of a plain `FindOption`.
   * It removes the repeated `getManyAndCount()` + `Math.ceil()` boilerplate
   * that every paginated endpoint otherwise hand-rolls.
   *
   * `page` is 1-based and `pageSize` defaults to 20; both are normalized
   * the same way as `findWithPage()` (non-positive / fractional values are
   * coerced to a sane value). Any `limit`/`offset`/`skip`/`take` previously
   * set on the builder is overridden by `page`/`pageSize`. The primary key
   * completes the builder's order, so rows with equal orderBy() values are
   * neither skipped nor repeated between two pages. The builder
   * itself is not mutated — a clone carries the LIMIT/OFFSET — so the same
   * instance can be paged again or reused for a different query.
   *
   * When the builder carries a to-many `*AndSelect` join (e.g.
   * `leftJoinRelationAndSelect("comments", ...)`), `total` counts distinct
   * root entities and the page is computed over distinct roots — `getCount()`
   * and `getMany()` apply two-phase root pagination, so a page never truncates
   * a root's children at the boundary nor reports the JOIN-multiplied row
   * count.
   *
   * @example
   * ```ts
   * const result = await em
   *   .createQueryBuilder(Post, "p")
   *   .leftJoin(User, "u", (j) => j.on("p.authorId", "=", "u.id"))
   *   .where("p.status", "published")
   *   .orderBy({ createdAt: "DESC" })
   *   .paginate({ page: 2, pageSize: 10 });
   *
   * result.data;          // Post[] for page 2
   * result.total;         // total matching rows (ignores LIMIT/OFFSET)
   * result.totalPages;    // Math.ceil(total / pageSize)
   * result.hasNextPage;   // page < totalPages
   * ```
   */
  async paginate(
    options: { page?: number; pageSize?: number } = {},
  ): Promise<PagePaginationResult<TResult>> {
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize, "pageSize");
    const paged = this.pageOf(page, pageSize);

    // Run the count and the page sequentially (as getManyAndCount() does):
    // SQLite has a single connection and cannot hold two concurrent
    // transactions, so parallel reads would throw "cannot start a
    // transaction within a transaction" there.
    const total = await paged.getCount();
    const data = await paged.getMany();
    return this.buildPage(data, total, page, pageSize);
  }

  /**
   * Offset-pagination variant of {@link paginate} that returns plain
   * objects via {@link getPartialMany} instead of deserialized entity
   * instances.
   *
   * Use this for projected list views (`select(["id", "title"])`) where
   * the page data does not need to be a class instance — `paginate()`
   * uses `getMany()`, which rejects partial selects that omit required
   * columns, whereas this method allows them. Mirrors the
   * `getManyAndCount()` / `getPartialManyAndCount()` pairing.
   *
   * @example
   * ```ts
   * const page = await em
   *   .createQueryBuilder(Post, "p")
   *   .select(["id", "title"])
   *   .orderBy({ id: "DESC" })
   *   .paginatePartial({ page: 1, pageSize: 20 });
   *
   * page.data; // Pick<Post, "id" | "title">[] — plain objects, not entities
   * ```
   */
  async paginatePartial(
    options: { page?: number; pageSize?: number } = {},
  ): Promise<PagePaginationResult<TResult>> {
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize, "pageSize");
    const paged = this.pageOf(page, pageSize);

    const total = await paged.getCount();
    const data = await paged.getPartialMany();
    return this.buildPage(data, total, page, pageSize);
  }

  /**
   * @internal A clone that reads one page, in a total order: see
   * {@link orderTiebreakers}. A locking read keeps the order it was given,
   * since MySQL locks every row it sorts.
   */
  private pageOf(page: number, pageSize: number) {
    const paged = this.clone();
    paged.offsetValue = (page - 1) * pageSize;
    paged.limitValue = pageSize;
    if (!this.lockClause) {
      const pagesRoots = this.hasToManyJoinedSelection() && this.resolveRootPkColumns().length > 0;
      paged.orderByClauses = [...this.orderByClauses, ...this.orderTiebreakers(pagesRoots)];
    }
    return paged;
  }

  /** @internal Assemble the page-pagination metadata envelope. */
  private buildPage(
    data: TResult[],
    total: number,
    page: number,
    pageSize: number,
  ): PagePaginationResult<TResult> {
    const totalPages = Math.ceil(total / pageSize);
    return {
      data,
      total,
      page,
      pageSize,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    };
  }

  /**
   * Keyset (cursor) pagination terminal — the seek-method counterpart to the
   * offset-based {@link paginate}. Instead of `LIMIT/OFFSET`, each page
   * starts after the previous page's last row, so latency stays flat on very
   * large tables and the window does not skip or duplicate rows when
   * concurrent inserts shift offsets. Pages exactly as
   * `EntityManager.findWithCursor()` does, through the same keyset, cursor
   * encoding, `take` normalization (`normalizePageSize`) and
   * {@link CursorPaginationResult} envelope.
   *
   * The option shape is {@link CursorPaginationOption} — `take` (page size,
   * default 20), `cursor` (Base64 token from a previous call), `orderBy` (sort
   * property, default the entity primary key), and `direction` (default
   * `"ASC"`). The builder's own WHERE / JOIN / soft-delete / tenant scoping is
   * preserved: the keyset predicate is appended through `andWhere()` rather
   * than rebuilding the query.
   *
   * The page is ordered by the sort property, then by the primary key —
   * every column of a composite key — so rows that share a sort value are
   * neither skipped nor repeated at a page boundary. A nullable sort property
   * keeps its NULL rows together at the end (ASC) or the start (DESC) on every
   * dialect. Any `orderBy()` already on the builder follows those keys; since
   * the primary key is unique, it does not change the order.
   *
   * Side-effect-free on `this`: all mutation happens on a {@link clone}, so the
   * source builder can be reused or paged again afterward.
   *
   * Like `findWithCursor()`, `hasNextPage` is detected by over-fetching one
   * extra row (`take + 1`), and `nextCursor` encodes the last row's sort value
   * and primary key — or is `null` on the final page.
   *
   * The cursor holds the values as the database has them, so a sort column
   * with a value `transformer` pages like any other. With a to-many
   * `*AndSelect` join a page is `take` root entities, each with all of its
   * joined rows.
   *
   * @example
   * ```ts
   * // First page
   * const first = await em
   *   .createQueryBuilder(Post, "p")
   *   .where("p.status", "published")
   *   .getCursor({ take: 20, orderBy: "id", direction: "ASC" });
   *
   * first.data;        // Post[] — up to 20 rows
   * first.hasNextPage; // true when a 21st row was over-fetched
   *
   * // Next page
   * if (first.nextCursor) {
   *   const second = await em
   *     .createQueryBuilder(Post, "p")
   *     .where("p.status", "published")
   *     .getCursor({ take: 20, cursor: first.nextCursor });
   * }
   * ```
   */
  async getCursor(
    option: CursorPaginationOption<T> = {},
  ): Promise<CursorPaginationResult<TResult>> {
    const direction = option.direction ?? "ASC";
    const pageSize = normalizePageSize(option.take);

    // The builder loads nothing implicitly — a relation on a getCursor()
    // page comes from a *AndSelect join declared on the builder. Refuse the
    // findWithCursor-only option rather than silently dropping it.
    if (requestedRelationNames(option.relations)?.length) {
      throw new InvalidQueryError(
        "getCursor() does not accept the relations option.",
        "Declare the relation on the builder with leftJoinRelationAndSelect(), or page with em.findWithCursor(Entity, { relations }).",
      );
    }

    // `option.orderBy` defaults to the primary key, matching findWithCursor.
    const pkColumns = this.cursorKeyColumns();
    const orderColumn = option.orderBy
      ? (this.propertyToColumnMap?.get(option.orderBy) ?? option.orderBy)
      : pkColumns[0];
    if (!orderColumn) {
      throw new InvalidQueryError(
        "Cursor pagination requires an orderBy column or a primary key.",
        "Pass orderBy in the getCursor() option, or add a primary key to the entity.",
      );
    }
    const plan: KeysetPlan = {
      orderColumn,
      pkColumns,
      isPkOrder: pkColumns.length === 0 || orderColumn === pkColumns[0],
      // The tables of a TABLE_PER_CLASS root number their rows independently.
      subKeyColumn: this.tpcFromSql && this.discriminatorColumnName,
      direction,
      pageSize,
      reads: this.cursorKeyReads([orderColumn, ...pkColumns]),
      cursor: null,
    };

    // Decode the incoming cursor with the same strictness as findWithCursor:
    // a cursor string that fails to decode, or carries another key shape, is
    // a hard error. A cursor minted before the keyset (`{v}` only) pages
    // that one transition page by the sort value alone.
    if (option.cursor) {
      plan.cursor = decodeCursorKey(option.cursor);
      if (plan.cursor === null || !cursorFitsKeyset(plan, plan.cursor)) {
        throw new InvalidQueryError(
          "Invalid cursor value.",
          "Ensure the cursor string was returned from a previous getCursor() call.",
        );
      }
    }

    // Operate on a clone so the source builder is untouched (as paginate() does).
    const paged = this.clone();

    // Honor the `withDeleted` option so soft-deleted rows can be included,
    // matching ReadExecutor.findWithCursor. A prior `.withDeleted()` on the
    // builder is preserved by clone(); this also lets the option request it.
    if (option.withDeleted) {
      paged.withDeleted();
    }

    // The keyset predicate is ANDed with the builder's existing WHERE /
    // JOIN / soft-delete / tenant clauses via the same andWhere() path.
    const wrap = (column: string) => internalState(this).databaseColumn(this.alias, column);
    const keyset = buildKeysetPredicate(plan, wrap);
    if (keyset) {
      paged.andWhere(keyset);
    }

    // The keyset keys lead the ORDER BY; an orderBy() on the builder follows.
    paged.orderByClauses = [
      ...buildKeysetOrderBy(plan, wrap),
      ...paged.orderByClauses,
    ];

    // Over-fetch one extra row to detect the next page. Keyset never uses OFFSET.
    paged.offsetValue = undefined;
    paged.limitValue = pageSize + 1;

    const { data, hasNextPage, nextCursor } = await paged.readCursorPage(
      plan,
      keyReadColumns(plan, wrap, (alias) => this.em.wrap(alias)),
    );

    return {
      data,
      hasNextPage,
      nextCursor,
      count: data.length,
    };
  }

  /**
   * @internal Reads the page of a builder `getCursor()` has set up. The next
   * cursor comes from the last row as the database returned it, not from its
   * entity, whose values went through the column types and transformers.
   *
   * @param keyReads The SELECT items of `plan.reads`.
   */
  private async readCursorPage(
    plan: KeysetPlan,
    keyReads: string[],
  ): Promise<{ data: TResult[]; hasNextPage: boolean; nextCursor: string | null }> {
    const cutPage = (rows: Array<Record<string, unknown>>) => {
      const { pageRows, hasNextPage } = sliceCursorPage(rows, plan.pageSize);
      const nextCursor = hasNextPage ? encodeNextCursor(plan, pageRows[pageRows.length - 1]) : null;
      return { pageRows: withoutKeyReads(plan, pageRows), hasNextPage, nextCursor };
    };

    this.validateRequiredColumns();

    // A to-many *AndSelect join pages over whole roots, as getMany() does.
    if (this.hasToManyJoinedSelection()) {
      const pkCols = this.resolveRootPkColumns();
      if (pkCols.length > 0) {
        const roots = await this.queryRootPkPage(pkCols, 0, plan.pageSize + 1, keyReads);
        const { pageRows, ...page } = cutPage(roots);
        return { data: await this.fetchRootsByPk(pkCols, pageRows, "entity"), ...page };
      }
      this.warnUnresolvableRootPage();
    }

    this.selectExpressions.push(...keyReads.map((column) => raw(column)));
    const { pageRows, ...page } = cutPage(await this.execQuery(this.toSql()));
    return { data: await this.hydrateRows(pageRows), ...page };
  }

  /**
   * @internal The key columns a cursor page reads a second time: those whose
   * value would not find the row again (see `keyExpressionFor`), and every
   * one when the rows do not hold the columns under their own names.
   */
  private cursorKeyReads(columns: string[]): KeysetPlan["reads"] {
    const internals = emInternals(this.em)._ctx;
    const dialect = internals.isMySqlFamily() ? "mysql" : internals.isSqlite?.() ? "sqlite" : "postgres";
    const source = joinedSourceContext(this.em);
    const ownNames =
      this.selectColumns === "*" &&
      this.aliasedProjections === null &&
      !this.rootSelectExpanded &&
      this.inheritanceStrategy !== "JOINED";
    return planKeyReads(
      columns,
      (column) =>
        keyExpressionFor(dialect, source ? keyColumnTypes(source, this.entity, column) : []) ??
        (ownNames ? undefined : KEY_AS_IS),
    );
  }

  /**
   * @internal The entity's primary-key columns in declared order — the
   * cursor's default sort column and its tiebreaker. Empty without a PK.
   */
  private cursorKeyColumns(): string[] {
    const metadata = emInternals(this.em).resolver?.resolveEntityMetadata(this.entity);
    return (metadata?.columns ?? [])
      .filter((column: ColumnMetadata) => column.options?.primary)
      .map((column: ColumnMetadata) => column.name);
  }

  // ── EXECUTION: Partial (typed plain objects) ───────────

  /**
   * Execute the query and return plain objects with `Pick<T, K>` typing.
   *
   * No deserialization — results are NOT class instances. `instanceof`
   * returns false and lifecycle hooks do not fire. Do not pass these
   * to `em.save()`.
   *
   * When `select()` is used, the return type narrows to `Pick<T, K>[]`,
   * preventing access to unselected columns at compile time.
   */
  async getPartialMany(): Promise<TResult[]> {
    // Two-phase root pagination, partial variant: same root-windowing concern
    // as getMany() (see there), but rows stay as plain projected objects. The
    // page's roots are selected first, then their (flat) rows are returned in
    // page order without truncating any root's children at the boundary.
    if (
      this.hasToManyJoinedSelection() &&
      (this.limitValue !== undefined || this.offsetValue !== undefined)
    ) {
      const pkCols = this.resolveRootPkColumns();
      if (pkCols.length > 0) {
        return (await this.fetchRootPage(pkCols, "partial")).rows;
      }
      this.warnUnresolvableRootPage();
    }

    const built = this.toSql();
    const rows = await this.execQuery<any>(built);
    return this.applyValidation(rows);
  }

  /**
   * Execute the query and return a single plain object or null.
   * Automatically adds LIMIT 1 if not already set.
   */
  async getPartialOne(): Promise<TResult | null> {
    if (this.limitValue === undefined) {
      this.limitValue = 1;
    }
    const results = await this.getPartialMany();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute the query and return both the page of plain objects and the
   * total count. Like {@link getManyAndCount} but returns plain projected
   * objects via {@link getPartialMany}. Runs sequentially (mirroring
   * {@link paginatePartial}) to stay safe on SQLite's single connection.
   */
  async getPartialManyAndCount(): Promise<[TResult[], number]> {
    const results = await this.getPartialMany();
    const count = await this.getCount();
    return [results, count];
  }

  // ── EXECUTION: Raw (untyped plain objects) ─────────────

  /**
   * Execute the query and return plain objects.
   *
   * Use when the result includes columns not in the entity definition
   * (e.g. `addSelect(sql\`COUNT(*)\`, "cnt")`). No deserialization,
   * no validation.
   *
   * The row type defaults to the keys `select()` / `addSelect()` named with
   * `.as("alias")`, or `Record<string, unknown>` when they named none.
   * Pass a type parameter to declare the row shape, and an optional
   * `coerce` map to normalize driver-native values — `mysql2` returns
   * `BIGINT` / `DECIMAL` as strings, `pg` returns `NUMERIC` as strings,
   * dates arrive as `Date` or string depending on driver options. The
   * coerce step removes the hand-written `Number(row.x)` boilerplate
   * that aggregate / analytics call sites otherwise accumulate.
   *
   * @example
   * ```ts
   * const rows = await qb
   *   .select([day.as("day"), count.as("completedCount")])
   *   .getRawMany<{ day: Date; completedCount: number }>({
   *     coerce: { day: "date", completedCount: "number" },
   *   });
   * ```
   */
  async getRawMany<T = TRaw>(
    options?: RawResultOptions<T>,
  ): Promise<T[]> {
    const built = this.toSql();
    const rows = await this.execQuery<Record<string, unknown>>(built);
    if (options?.coerce) {
      return coerceRows<T>(rows, options.coerce);
    }
    return rows as unknown as T[];
  }

  /**
   * Execute the query and return a single plain object or null.
   * Automatically adds LIMIT 1 if not already set.
   *
   * Accepts the same type parameter and `coerce` option as
   * {@link getRawMany}.
   */
  async getRawOne<T = TRaw>(
    options?: RawResultOptions<T>,
  ): Promise<T | null> {
    if (this.limitValue === undefined) {
      this.limitValue = 1;
    }
    const results = await this.getRawMany<T>(options);
    return results.length > 0 ? results[0] : null;
  }

  // ── EXECUTION: Streaming ────────────────────────────────

  /**
   * Stream results as an AsyncGenerator, fetching in batches via LIMIT/OFFSET.
   * Avoids loading the entire result set into memory.
   *
   * @param batchSize Number of rows per batch (default: 1000)
   */
  async *stream(batchSize = 1000): AsyncGenerator<TResult, void, undefined> {
    for await (const batch of this.streamBatch(batchSize)) {
      for (const row of batch) {
        yield row;
      }
    }
  }

  /**
   * Stream results as arrays (windows) via LIMIT/OFFSET — each yielded value
   * is a full batch of up to `batchSize` rows. Complements {@link stream},
   * which yields rows one at a time.
   *
   * Matches the `stream`/`streamBatch` pair on `EntityManager` and
   * `BaseRepository` for naming consistency.
   *
   * Every batch is a statement of its own, so the builder's order is completed
   * with the primary key: rows with equal orderBy() values would otherwise
   * change places between two batches and be skipped or repeated.
   *
   * With a joined to-many selection (`leftJoinRelationAndSelect("books", …)`)
   * `batchSize` and `limit()` count root entities, as in {@link getMany}, and
   * a batch holds every joined row of its roots.
   *
   * @param batchSize Number of rows per window (default: 1000)
   */
  async *streamBatch(batchSize = 1000): AsyncGenerator<TResult[], void, undefined> {
    const effectiveBatchSize = Math.max(batchSize, 1);

    // A limit()/offset() already set on the builder is the window the stream
    // covers — batching happens inside it. It used to be overwritten by the
    // internal batch values, silently streaming the whole table. The tuple
    // form of limitValue is only ever produced internally (limit() takes a
    // number), but unpack it defensively.
    let currentOffset = this.offsetValue ?? 0;
    let remaining: number;
    if (Array.isArray(this.limitValue)) {
      currentOffset = this.offsetValue ?? this.limitValue[0];
      remaining = this.limitValue[1];
    } else {
      remaining = this.limitValue ?? Infinity;
    }

    // Root entities are paged in place of rows when a to-many selection
    // multiplies them (see fetchRootPage).
    const rootPkCols = this.hasToManyJoinedSelection() ? this.resolveRootPkColumns() : [];
    const tiebreakers = this.orderTiebreakers(rootPkCols.length > 0);

    while (remaining > 0) {
      const size = Math.min(effectiveBatchSize, remaining);
      const cloned = this.clone();
      cloned.orderByClauses = [...this.orderByClauses, ...tiebreakers];
      cloned.offsetValue = currentOffset;
      cloned.limitValue = size;

      let batch: TResult[];
      let advanced: number;
      if (rootPkCols.length > 0) {
        ({ rows: batch, rootCount: advanced } = await cloned.fetchRootPage(rootPkCols, "partial"));
      } else {
        batch = await cloned.getPartialMany();
        advanced = batch.length;
      }
      if (advanced === 0) break;

      if (batch.length > 0) yield batch;

      remaining -= advanced;
      if (advanced < size) break;
      currentOffset += advanced;
    }
  }

  /**
   * The ORDER BY entries that complete the builder's order to a total one for
   * {@link streamBatch} and {@link paginate}. They follow the last entry's
   * direction, so an index on the ordered column still serves the statement
   * read either way.
   */
  private orderTiebreakers(pagesRoots: boolean): typeof this.orderByClauses {
    const direction = this.orderByClauses[this.orderByClauses.length - 1]?.direction ?? "ASC";
    const ordered = new Set(this.orderByClauses.map((entry) => entry.column));
    return this.tiebreakerColumns(pagesRoots)
      .filter((column) => !ordered.has(column))
      .map((column) => ({ column, direction }));
  }

  /**
   * What tells two result rows apart, in terms the statement may order by:
   *
   * - a page of root entities: the root's key;
   * - DISTINCT: the selected columns, the only ones PostgreSQL accepts there,
   *   also of a GROUP BY;
   * - GROUP BY: the group keys. One that carries a bound value is left out,
   *   since PostgreSQL does not match it with the GROUP BY it repeats;
   * - an aggregate over all rows: nothing, it is one row;
   * - any other query: the root's key, and the key of each joined entity that
   *   can match several rows. With the key of one that cannot, MySQL and
   *   MariaDB would sort the whole join instead of reading an index. A join on
   *   a table name has no known key.
   */
  private tiebreakerColumns(pagesRoots: boolean): Array<string | Sql> {
    const rootKey = this.cursorKeyColumns().map((column) =>
      internalState(this).databaseColumn(this.alias, column),
    );
    if (pagesRoots) return rootKey;
    // The tables of a TABLE_PER_CLASS root number their rows independently.
    if (this.tpcFromSql && this.discriminatorColumnName) {
      rootKey.push(`${this.em.wrap(this.alias)}.${this.em.wrap(this.discriminatorColumnName)}`);
    }

    const allColumns = `${this.em.wrap(this.alias)}.*`;
    const selected = this.selectListText(allColumns);
    if (this.distinct) {
      return selected.flatMap((item) =>
        item === allColumns ? rootKey : [/\sAS\s+((["`])(?:(?!\2).)+\2|[^\s"'`(),]+)\s*$/i.exec(item)?.[1] ?? item],
      );
    }
    if (this.groupByCols.length > 0) {
      return this.groupByCols.filter((key) => key.values.length === 0);
    }
    if (this.havingClauses.length > 0 || selected.some(isUngroupedAggregate)) return [];

    const resolver = emInternals(this.em).resolver;
    const { toOneAliases, unionAliases } = internalState(this);
    const inheritance = emInternals(this.em)._ctx?.getInheritanceResolver?.();
    const joinedKeys = this.joinClauses.flatMap((clause) => {
      if (toOneAliases.has(clause.alias) || !clause.joinedEntity) return [];
      const columns = (resolver?.resolveEntityMetadata(clause.joinedEntity)?.columns ?? []) as ColumnMetadata[];
      const key = columns.filter((column) => column.options?.primary).map((column) => column.name);
      if (inheritance && key.length > 0 && unionAliases.has(clause.alias)) {
        key.push(tpcDiscriminatorColumn(inheritance, clause.joinedEntity));
      }
      return key.map((name) => `${this.em.wrap(clause.alias)}.${this.em.wrap(name)}`);
    });
    return [...rootKey, ...joinedKeys];
  }

  /** The SELECT list's items as text; `allColumns` stands for the root's own. */
  private selectListText(allColumns: string): string[] {
    const columns =
      this.aliasedProjections !== null
        ? renderProjections(
            this.aliasedProjections,
            internalState(this).columnResolver,
            this.dialectExpression,
            (name) => this.em.wrap(name),
          ).map((item) => item.sql)
        : this.selectColumns === "*"
          ? this.tptSelectColumns ?? [allColumns]
          : this.selectColumns;
    return [...columns, ...this.selectExpressions.map((item) => item.sql)];
  }

  // ── EXECUTION: Utility ─────────────────────────────────

  /**
   * @internal Does this builder carry a to-many (`one-to-many`) joined
   * selection registered by an `*AndSelect` method? Such joins multiply root
   * rows, which changes both COUNT and LIMIT/OFFSET semantics — a plain
   * `COUNT(*)` overcounts, and a row-level LIMIT can truncate a root's
   * children at the page boundary.
   */
  protected hasToManyJoinedSelection(): boolean {
    return this.joinedSelections.some((s) => s.kind === "one-to-many");
  }

  /**
   * @internal Resolve the root entity's primary-key columns from metadata.
   * Returns one `{ name, propertyKey }` entry per PK column (composite PKs
   * yield several). `name` is the DB column — used for raw-row keying and SQL
   * identifiers; `propertyKey` is the entity property — used to read hydrated
   * instances. Empty when metadata is unavailable. PK membership matches the
   * grouping in {@link transformJoinedEntityRows} (`options.primary`).
   */
  protected resolveRootPkColumns(): Array<{ name: string; propertyKey: string }> {
    const resolver = emInternals(this.em).resolver;
    const meta = resolver?.resolveEntityMetadata?.(this.entity);
    if (!meta) return [];
    const pks: Array<{ name: string; propertyKey: string }> = [];
    for (const c of (meta.columns ?? []) as ColumnMetadata[]) {
      if (!c.options?.primary) continue;
      const name = c.name;
      if (typeof name !== "string" || name.length === 0) continue;
      pks.push({ name, propertyKey: (c.propertyKey as string) ?? name });
    }
    return pks;
  }

  /**
   * @internal Apply the shared FROM + JOIN + WHERE (soft-delete auto-filter +
   * tenant predicate) source to a count/distinct-style {@link RawQueryBuilder}.
   * Re-derives the same row source as {@link toSql} without mutating shared
   * state. The caller owns the SELECT clause (issued before) and any
   * GROUP BY / HAVING (issued after).
   */
  private applyCountSource(qb: RawQueryBuilder): void {
    const tableName = this.resolveTableName();

    // TPC polymorphic: FROM UNION ALL subquery
    if (this.tpcFromSql) {
      qb.from(sql`(${this.tpcFromSql})`, `AS ${this.em.wrap(this.alias)}`);
    } else {
      qb.from(`${this.em.wrapTable(tableName)} AS ${this.em.wrap(this.alias)}`);
    }

    for (const j of this.joinClauses) {
      qb.join(
        j.type,
        joinTarget(this.em, j),
        this.em.wrap(j.alias),
        this.scopedJoinCondition(j),
      );
    }

    // Soft delete auto-filter (re-derive, don't mutate shared state)
    const countWhere = [...this.whereClauses];
    const resolver = emInternals(this.em).resolver;
    if (resolver) {
      const deletedAtColumn = resolver.getDeletedAtColumn(this.entity);
      if (deletedAtColumn && !this.withDeletedFlag) {
        countWhere.push(Conditions.isNull(this.col(deletedAtColumn)));
      }
    }

    this.appendTenantPredicate(countWhere, this.entity, this.alias);

    qb.where(countWhere);
  }

  /**
   * Execute a COUNT query with the same WHERE/JOIN conditions.
   *
   * When a to-many (`one-to-many`) `*AndSelect` join is present, the JOIN
   * multiplies root rows, so a plain `COUNT(*)` over the joined row set
   * overcounts. In that case — and only when there is no GROUP BY / HAVING —
   * the count is taken over distinct root entities via a
   * `COUNT(*) FROM (SELECT DISTINCT <root pk> ...) ` wrapper, which is portable
   * across MySQL / PostgreSQL / SQLite and composite-PK safe. Hand-written
   * joins added through `leftJoin()/innerJoin()` without a joined selection
   * keep the plain `COUNT(*)` behavior (the caller may genuinely want the
   * multiplied row count).
   *
   * With a GROUP BY the query yields one row per group, so the count is the
   * **number of groups** surviving HAVING — the same contract
   * `EntityManager.findAndCount()` / `findWithPage()` apply to
   * `FindOption.groupBy`, which keeps `getManyAndCount()` / `paginate()`
   * totals consistent with the grouped rows they accompany. It is computed as
   * `COUNT(*) FROM (SELECT 1 ... GROUP BY ... HAVING ...)`. Per-group sizes
   * are not what this method returns: project them explicitly, e.g.
   * `addSelect(u.id.count().as("cnt"))` + `getRawMany()`.
   */
  async getCount(): Promise<number> {
    const internals = emInternals(this.em)._ctx;
    const dbType = internals.isMySqlFamily()
      ? "mysql"
      : internals.isSqlite?.()
        ? "sqlite"
        : "postgresql";

    // Distinct-root count: only when a to-many joined selection multiplies
    // rows and the query carries no GROUP BY / HAVING (a GROUP BY takes the
    // grouped branch below) and the root PK is resolvable.
    if (
      this.groupByCols.length === 0 &&
      this.havingClauses.length === 0 &&
      this.hasToManyJoinedSelection()
    ) {
      const rootPkCols = this.resolveRootPkColumns();
      if (rootPkCols.length > 0) {
        const refs = rootPkCols.map(
          (c) => `${this.em.wrap(this.alias)}.${this.em.wrap(c.name)}`,
        );
        const inner = RawQueryBuilderFactory.create() as RawQueryBuilder;
        inner.setDatabaseType(dbType);
        inner.selectDistinct(refs);
        this.applyCountSource(inner);

        const outer = RawQueryBuilderFactory.create() as RawQueryBuilder;
        outer.setDatabaseType(dbType);
        outer.select(["COUNT(*) AS count"]);
        outer.from(sql`(${inner.build()})`, `AS ${this.em.wrap("count_src")}`);

        const built = outer.build();
        const rows = await this.execQuery<{ count: string | number }>(built);
        if (rows.length === 0) return 0;
        return Number(rows[0].count);
      }
    }

    // Grouped count: the data query returns one row per group, so the total
    // paired with it must be the number of groups surviving HAVING. A bare
    // `SELECT COUNT(*) ... GROUP BY ...` yields one row per group and reading
    // its first row reports the size of an arbitrary group instead. The
    // derived table projects a constant rather than the group expressions:
    // naming those would need synthetic aliases (MySQL rejects duplicate
    // derived-table column names such as `u.id, p.id`) and a parameterized
    // expression would have to match the GROUP BY text byte-for-byte on
    // PostgreSQL.
    if (this.groupByCols.length > 0) {
      const inner = RawQueryBuilderFactory.create() as RawQueryBuilder;
      inner.setDatabaseType(dbType);
      inner.select(["1"]);
      this.applyCountSource(inner);
      inner.groupBy(internalState(this).groupByKeys());
      if (this.havingClauses.length > 0) {
        inner.having(this.havingClauses);
      }

      const outer = RawQueryBuilderFactory.create() as RawQueryBuilder;
      outer.setDatabaseType(dbType);
      outer.select(["COUNT(*) AS count"]);
      outer.from(
        sql`(${inner.build()})`,
        `AS ${this.em.wrap("grouped_src")}`,
      );

      const built = outer.build();
      const rows = await this.execQuery<{ count: string | number }>(built);
      if (rows.length === 0) return 0;
      return Number(rows[0].count);
    }

    const qb = RawQueryBuilderFactory.create() as RawQueryBuilder;
    qb.setDatabaseType(dbType);
    qb.select(["COUNT(*) AS count"]);
    this.applyCountSource(qb);

    // HAVING without GROUP BY treats the whole row source as one group:
    // the single COUNT(*) row is kept or filtered out (-> 0).
    if (this.havingClauses.length > 0) {
      qb.having(this.havingClauses);
    }

    const built = qb.build();
    const rows = await this.execQuery<{ count: string | number }>(built);
    if (rows.length === 0) return 0;
    return Number(rows[0].count);
  }

  /**
   * @internal Run a scalar aggregate (SUM / AVG / MIN / MAX) over the
   * builder's current FROM / JOIN / WHERE row source. Reuses
   * {@link applyCountSource} so the soft-delete auto-filter and tenant
   * predicate match {@link getCount}. GROUP BY / HAVING / ORDER BY and
   * LIMIT / OFFSET are intentionally omitted because the result is a single
   * scalar. Mirrors `EntityManager`'s aggregate semantics: a `NULL` / empty
   * result coerces to `0`, and driver-native numeric strings (e.g. a
   * PostgreSQL `NUMERIC`) are normalized to a JS `number`.
   */
  private async aggregateScalar(
    fn: "SUM" | "AVG" | "MIN" | "MAX",
    column: ColumnOf<T>,
  ): Promise<number> {
    const internals = emInternals(this.em)._ctx;
    const dbType = internals.isMySqlFamily()
      ? "mysql"
      : internals.isSqlite?.()
        ? "sqlite"
        : "postgresql";

    // Distinct-root aggregate: when a to-many `*AndSelect` join multiplies
    // root rows and the query carries no GROUP BY / HAVING, a plain
    // `<FN>(col)` over the joined row set counts each root's value once per
    // joined child, inflating SUM/AVG (and breaking MIN/MAX dedup). Mirror
    // getCount()'s distinct-root wrapper: aggregate the ROOT column over a
    // `SELECT DISTINCT <root pk>, <col> AS agg_val` subquery so each root
    // contributes its value exactly once.
    if (
      this.groupByCols.length === 0 &&
      this.havingClauses.length === 0 &&
      this.hasToManyJoinedSelection()
    ) {
      const rootPkCols = this.resolveRootPkColumns();
      if (rootPkCols.length > 0) {
        const refs = rootPkCols.map(
          (c) => `${this.em.wrap(this.alias)}.${this.em.wrap(c.name)}`,
        );
        const inner = RawQueryBuilderFactory.create() as RawQueryBuilder;
        inner.setDatabaseType(dbType);
        inner.selectDistinct([
          ...refs,
          `${this.resolveColumn(column)} AS ${this.em.wrap("agg_val")}`,
        ]);
        this.applyCountSource(inner);

        const outer = RawQueryBuilderFactory.create() as RawQueryBuilder;
        outer.setDatabaseType(dbType);
        outer.select([
          `${fn}(${this.em.wrap("agg_val")}) AS ${this.em.wrap("result")}`,
        ]);
        outer.from(sql`(${inner.build()})`, `AS ${this.em.wrap("agg_src")}`);

        const built = outer.build();
        const rows = await this.execQuery<{ result: string | number | null }>(
          built,
        );
        if (rows.length === 0) return 0;
        const value = rows[0].result;
        return value === null || value === undefined
          ? 0
          : internalState(this).aggregateFromStored(
              fn,
              String(column),
              aggregateToNumber(value, `${fn}(${String(column)})`),
            );
      }
    }

    const qb = RawQueryBuilderFactory.create() as RawQueryBuilder;
    qb.setDatabaseType(dbType);
    // resolveColumn() maps property -> DB column and escapes the identifier
    // with the driver's wrap helper, so no raw column text is concatenated.
    qb.select([
      `${fn}(${this.resolveColumn(column)}) AS ${this.em.wrap("result")}`,
    ]);
    this.applyCountSource(qb);

    const built = qb.build();
    const rows = await this.execQuery<{ result: string | number | null }>(built);
    if (rows.length === 0) return 0;
    const value = rows[0].result;
    return value === null || value === undefined
      ? 0
      : internalState(this).aggregateFromStored(
          fn,
          String(column),
          aggregateToNumber(value, `${fn}(${String(column)})`),
        );
  }

  /**
   * Execute a `SUM(<column>)` over the same FROM / JOIN / WHERE conditions
   * as the built query (soft-delete and tenant scoping included). Returns
   * `0` when no rows match, matching `EntityManager.sum()`.
   */
  async getSum(column: ColumnOf<T>): Promise<number> {
    return this.aggregateScalar("SUM", column);
  }

  /**
   * Execute an `AVG(<column>)` over the same FROM / JOIN / WHERE conditions
   * as the built query. Returns `0` when no rows match, matching
   * `EntityManager.avg()`.
   */
  async getAvg(column: ColumnOf<T>): Promise<number> {
    return this.aggregateScalar("AVG", column);
  }

  /**
   * Execute a `MIN(<column>)` over the same FROM / JOIN / WHERE conditions
   * as the built query. Returns `0` when no rows match, matching
   * `EntityManager.min()`.
   */
  async getMin(column: ColumnOf<T>): Promise<number> {
    return this.aggregateScalar("MIN", column);
  }

  /**
   * Execute a `MAX(<column>)` over the same FROM / JOIN / WHERE conditions
   * as the built query. Returns `0` when no rows match, matching
   * `EntityManager.max()`.
   */
  async getMax(column: ColumnOf<T>): Promise<number> {
    return this.aggregateScalar("MAX", column);
  }

  /**
   * @internal Two-phase root pagination (TypeORM-style) for queries that carry
   * a to-many `*AndSelect` join plus LIMIT/OFFSET.
   *
   * Phase 1 selects the page of distinct root primary keys honoring the
   * builder's FROM/JOIN/WHERE/ORDER BY + LIMIT/OFFSET, so the window picks
   * whole roots rather than JOIN-multiplied rows. Phase 2 re-runs the full
   * `*AndSelect` query filtered by `root.pk IN (<page>)` WITHOUT LIMIT/OFFSET,
   * hydrates as usual (full child arrays), then reorders the roots to match
   * the phase-1 page order.
   *
   * @param mode `"entity"` hydrates via getMany() (grouped roots); `"partial"`
   *             returns plain projected rows via getPartialMany().
   * @returns the page's rows and how many roots it holds: a partial page has
   *          one row per joined child, so its length says nothing about how
   *          far the window moved.
   */
  private async fetchRootPage(
    pkCols: Array<{ name: string; propertyKey: string }>,
    mode: "entity" | "partial",
  ): Promise<{ rows: TResult[]; rootCount: number }> {
    const offset = this.offsetValue ?? 0;
    const limit =
      typeof this.limitValue === "number" ? this.limitValue : undefined;

    // Phase 1: page of distinct root PKs in ORDER BY order.
    const pkRows = await this.queryRootPkPage(pkCols, offset, limit);
    return {
      rows: await this.fetchRootsByPk(pkCols, pkRows, mode),
      rootCount: pkRows.length,
    };
  }

  /**
   * @internal Phase 2 of {@link fetchRootPage}: the roots `pkRows` names, in
   * that order, with everything the builder selects.
   */
  private async fetchRootsByPk(
    pkCols: Array<{ name: string; propertyKey: string }>,
    pkRows: Array<Record<string, unknown>>,
    mode: "entity" | "partial",
  ): Promise<TResult[]> {
    if (pkRows.length === 0) return [];
    // The full query filtered to the page's roots, unpaged. The clone has no
    // LIMIT/OFFSET, so its getMany()/getPartialMany() does not re-enter the
    // two-phase path.
    const phase2 = this.clone();
    phase2.offsetValue = undefined;
    phase2.limitValue = undefined;
    phase2.whereClauses = [
      ...phase2.whereClauses,
      this.buildRootPkInCondition(pkCols, pkRows),
    ];
    const data =
      mode === "entity"
        ? await phase2.getMany()
        : await phase2.getPartialMany();

    return this.reorderByPkPage(data, pkCols, pkRows, mode);
  }

  /**
   * @internal Build and run the phase-1 query: a `SELECT DISTINCT <root pk>`
   * over the same FROM/JOIN/WHERE/ORDER BY as the main query, windowed by
   * LIMIT/OFFSET. Returns the raw PK rows (keyed by DB column name).
   *
   * PostgreSQL requires every ORDER BY expression to appear in the
   * `SELECT DISTINCT` list, so the (string) order-by column expressions are
   * appended to the select list, deduplicated. Order-by entries backed by a
   * parameterized `Sql` expression (e.g. an aggregate/scalar expression) are
   * not added and may be rejected by PostgreSQL — such orderings are uncommon
   * for to-many root pages. `extraColumns` are SELECT items that depend on the
   * root row alone.
   */
  private async queryRootPkPage(
    pkCols: Array<{ name: string; propertyKey: string }>,
    offset: number,
    limit: number | undefined,
    extraColumns: string[] = [],
  ): Promise<Array<Record<string, unknown>>> {
    const internals = emInternals(this.em)._ctx;
    const isMySql = internals.isMySqlFamily();
    const dbType = isMySql
      ? "mysql"
      : internals.isSqlite?.()
        ? "sqlite"
        : "postgresql";

    const qb = RawQueryBuilderFactory.create() as RawQueryBuilder;
    qb.setDatabaseType(dbType);

    const refs = pkCols.map(
      (c) => `${this.em.wrap(this.alias)}.${this.em.wrap(c.name)}`,
    );
    const selectExprs = [...refs];
    const seen = new Set(refs);
    for (const entry of this.orderByClauses) {
      if (typeof entry.column === "string" && !seen.has(entry.column)) {
        seen.add(entry.column);
        selectExprs.push(entry.column);
      }
    }
    qb.selectDistinct([...selectExprs, ...extraColumns]);
    this.applyCountSource(qb);

    if (this.orderByClauses.length > 0) {
      qb.appendSql(this.renderOrderBy(isMySql));
    }

    if (limit !== undefined) {
      qb.limit([offset, limit]);
    } else if (offset > 0) {
      // MySQL requires LIMIT alongside OFFSET.
      if (isMySql) qb.limit([offset, Number.MAX_SAFE_INTEGER]);
      else qb.offset(offset);
    }

    return this.execQuery<Record<string, unknown>>(qb.build());
  }

  /**
   * @internal Build the `root.pk IN (<page>)` predicate for phase 2. Uses a
   * scalar IN list for single-column PKs and a row-value tuple IN list for
   * composite PKs (`(a, b) IN ((1,2), (3,4))`) — supported by MySQL,
   * PostgreSQL, and SQLite.
   */
  private buildRootPkInCondition(
    pkCols: Array<{ name: string; propertyKey: string }>,
    pkRows: Array<Record<string, unknown>>,
  ): Sql {
    const refs = pkCols.map(
      (c) => `${this.em.wrap(this.alias)}.${this.em.wrap(c.name)}`,
    );
    if (pkCols.length === 1) {
      const values = pkRows.map((r) => r[pkCols[0].name]);
      return Conditions.in(refs[0], values);
    }
    const lhs = join(
      refs.map((r) => raw(r)),
      ", ",
    );
    const tuples = pkRows.map(
      (r) =>
        sql`(${join(
          pkCols.map((c) => sql`${r[c.name] as RawValue}`),
          ", ",
        )})`,
    );
    return sql`(${lhs}) IN (${join(tuples, ", ")})`;
  }

  /**
   * @internal Reorder phase-2 results to match the phase-1 page order, keying
   * each result by its root PK. Entity results are keyed by entity property
   * (hydrated instances); partial rows are keyed by the aliased root PK column
   * (`${alias}_${pk}`, falling back to the bare column). Multiple rows that map
   * to the same root (partial mode) are kept together and emitted in page
   * order.
   */
  private reorderByPkPage(
    data: TResult[],
    pkCols: Array<{ name: string; propertyKey: string }>,
    pkRows: Array<Record<string, unknown>>,
    mode: "entity" | "partial",
  ): TResult[] {
    const SEP = "\u0000";
    const rowKey = (r: Record<string, unknown>): string =>
      pkCols.map((c) => String(r[c.name])).join(SEP);
    const dataKey = (e: any): string =>
      mode === "entity"
        ? pkCols.map((c) => String(e?.[c.propertyKey])).join(SEP)
        : pkCols
            .map((c) => {
              const aliased = e?.[`${this.alias}_${c.name}`];
              return String(aliased !== undefined ? aliased : e?.[c.name]);
            })
            .join(SEP);

    const groups = new Map<string, TResult[]>();
    for (const e of data) {
      const k = dataKey(e);
      const g = groups.get(k);
      if (g) g.push(e);
      else groups.set(k, [e]);
    }

    const ordered: TResult[] = [];
    for (const r of pkRows) {
      const k = rowKey(r);
      const g = groups.get(k);
      if (g) {
        ordered.push(...g);
        groups.delete(k);
      }
    }
    return ordered;
  }

  /**
   * @internal Emit a debug-level warning when LIMIT/OFFSET is combined with a
   * to-many `*AndSelect` join but the root primary key cannot be resolved, so
   * two-phase root pagination is skipped and the page may truncate a root's
   * children at the boundary.
   */
  private warnUnresolvableRootPage(): void {
    new Logger("SelectQueryBuilder").debug(
      `LIMIT/OFFSET combined with a to-many *AndSelect join on ` +
        `${this.entity.name}, but the root primary key could not be resolved. ` +
        `The page is computed over JOIN-multiplied rows and may truncate a ` +
        `root's children at the page boundary.`,
    );
  }

  /**
   * Check if any rows match the conditions.
   * Uses `SELECT 1 ... LIMIT 1` for early termination instead of COUNT(*).
   */
  async exists(): Promise<boolean> {
    const tableName = this.resolveTableName();
    const qb = RawQueryBuilderFactory.create() as RawQueryBuilder;

    const internals = emInternals(this.em)._ctx;
    if (internals.isMySqlFamily()) qb.setDatabaseType("mysql");
    else if (internals.isSqlite?.()) qb.setDatabaseType("sqlite");
    else qb.setDatabaseType("postgresql");

    qb.select(["1"]);

    // TPC polymorphic: FROM UNION ALL subquery
    if (this.tpcFromSql) {
      qb.from(sql`(${this.tpcFromSql})`, `AS ${this.em.wrap(this.alias)}`);
    } else {
      qb.from(`${this.em.wrapTable(tableName)} AS ${this.em.wrap(this.alias)}`);
    }

    for (const j of this.joinClauses) {
      qb.join(
        j.type,
        joinTarget(this.em, j),
        this.em.wrap(j.alias),
        this.scopedJoinCondition(j),
      );
    }

    // Soft delete auto-filter (don't mutate shared state)
    const existsWhere = [...this.whereClauses];
    const resolver = emInternals(this.em).resolver;
    if (resolver) {
      const deletedAtColumn = resolver.getDeletedAtColumn(this.entity);
      if (deletedAtColumn && !this.withDeletedFlag) {
        existsWhere.push(Conditions.isNull(this.col(deletedAtColumn)));
      }
    }

    this.appendTenantPredicate(existsWhere, this.entity, this.alias);

    qb.where(existsWhere);
    qb.limit(1);

    const built = qb.build();
    const rows = await this.execQuery<Record<string, unknown>>(built);
    return rows.length > 0;
  }

  /**
   * Check if any rows match the conditions — the `get`-prefixed terminal
   * alias of {@link exists}, kept consistent with the other `get*` terminals
   * (`getMany` / `getCount` / ...) and `EntityManager.exists()`. Uses the same
   * efficient `SELECT 1 ... LIMIT 1` form.
   */
  async getExists(): Promise<boolean> {
    return this.exists();
  }

  /**
   * Return the query plan for the built SELECT, mirroring
   * `EntityManager.explain()`'s {@link ExplainResult} shape. The plan is
   * computed for the exact query produced by {@link toSql} (WHERE / JOIN /
   * ORDER BY / LIMIT included), prefixed with the driver's `EXPLAIN` syntax
   * and parsed by the dialect-aware {@link ExplainQueryHandler}.
   *
   * @throws InvalidQueryError when the active driver does not support EXPLAIN.
   */
  async explain(): Promise<ExplainResult> {
    const internals = emInternals(this.em)._ctx;
    const driver = internals.getDriver?.();
    if (!driver || !driver.supportsExplain()) {
      throw new InvalidQueryError(
        "EXPLAIN is not supported by the current database driver.",
        "Use a driver that supports EXPLAIN (MySQL, PostgreSQL, or SQLite).",
      );
    }

    const built = this.toSql();
    const explainPrefix = driver.buildExplainSql("");
    const explainQuery = sql`${raw(explainPrefix)}${built}`;
    const rawRows = await runInternalQuery(() =>
      this.em.query<Record<string, unknown>>(explainQuery),
    );

    // Reuse the dialect-aware parser EntityManager.explain() relies on so the
    // ExplainResult shape (rows/type/possibleKeys/key/cost) stays identical.
    const handler = new ExplainQueryHandler(
      emInternals(this.em).resolver,
      internals,
    );
    return handler.parseExplainResult(rawRows ?? []);
  }

  // ── Private ─────────────────────────────────────────────

  /**
   * Validate that all required (non-nullable) columns are included in
   * the select() projection. Only runs when select() was called with
   * specific columns. Throws OrmError if required columns are missing.
   */
  protected validateRequiredColumns(): void {
    if (this.selectedPropertyKeys === null) return;

    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, this.entity.prototype) ??
      Reflect.getMetadata(COLUMN_TOKEN, this.entity) ??
      [];

    if (columns.length === 0) return;

    const selectedSet = new Set(this.selectedPropertyKeys);
    const missing: string[] = [];

    for (const col of columns) {
      const opts = col.options ?? ({} as any);
      const isRequired =
        opts.nullable !== true &&
        opts.default === undefined &&
        opts.autoIncrement !== true;

      const key = col.propertyKey ?? col.name;
      if (isRequired && key && !selectedSet.has(key)) {
        missing.push(key);
      }
    }

    if (missing.length > 0) {
      throw new OrmError(
        OrmErrorCode.MISSING_REQUIRED_COLUMNS,
        `getMany() requires all non-nullable columns when using select(). ` +
          `Missing: [${missing.join(", ")}]. ` +
          `Use getPartialMany() to skip this check.`,
      );
    }
  }

  /**
   * Apply row-level and/or array-level validation to query results.
   * When no validators are attached, returns the rows as-is (zero overhead).
   */
  protected applyValidation(rows: any[]): TResult[] {
    let result = rows as TResult[];

    // Row-level validation
    if (this.rowValidator) {
      const v = this.rowValidator;
      if (typeof v === "function") {
        result = result.map(v);
      } else {
        // Zod-style: object with .parse() method
        result = result.map((row) => v.parse(row));
      }
    }

    // Array-level validation
    if (this.arrayValidatorFn) {
      const v = this.arrayValidatorFn;
      if (typeof v === "function") {
        result = v(result);
      } else {
        result = v.parse(result);
      }
    }

    return result;
  }

  /** The names an unexpanded `alias.*` returns the root's columns under. */
  private rootColumnNames(): string[] {
    const { polymorphicRootColumns, joinedChildColumns } = internalState(this);
    const hierarchy = this.tptPolymorphicSelectColumns ? joinedSourceContext(this.em) : undefined;
    const metadata = emInternals(this.em).resolver?.resolveEntityMetadata?.(this.entity);
    return [
      ...readColumns(this.em, this.entity, metadata, this.propertyToColumnMap ?? new Map()),
      ...(polymorphicRootColumns ?? joinedChildColumns ?? []),
      ...(hierarchy ? joinedSubclassColumns(hierarchy, this.entity).map((column) => column.alias) : []),
    ];
  }

  // ── Inheritance deserialization ─────────────────────────

  /**
   * STI/TPC polymorphic: read discriminator value from each row and
   * instantiate the correct subclass through ResultTransformer, so the
   * reverse column mapping (`@Column({ name })`, NamingStrategy) and the
   * column transformers apply as they do to a non-polymorphic getMany() —
   * handing the row to the deserializer directly left every renamed column
   * under its DB name. A TPC row keeps only its own table's columns.
   */
  private deserializePolymorphic(rows: any[]): any[] {
    const tpcRowPruner = internalState(this).tpcRowPruner;
    return ResultTransformerFactory.create().toPolymorphicEntities(
      this.entity,
      { results: tpcRowPruner ? tpcRowPruner(rows) : rows } as any,
      this.discriminatorMap!,
      this.discriminatorColumnName!,
      undefined,
      this.rowShape(),
    );
  }

  /** Rows of the queried class, cut to its columns in a SINGLE_TABLE hierarchy. */
  private shapeRows(rows: any[]): any[] {
    const shape = this.rowShape();
    return shape ? rows.map((row) => shape(this.entity, row)) : rows;
  }

  /**
   * The SINGLE_TABLE row shape with the columns the caller selected by name
   * put back (`explicitColumns`). Undefined outside a hierarchy.
   */
  private rowShape(): RowShape | undefined {
    const { stiRowShape: shape, explicitColumns } = internalState(this);
    if (!shape || explicitColumns.size === 0) return shape;
    const keep = [...explicitColumns];
    return (entityClass, row) => {
      const shaped = shape(entityClass, row);
      for (const key of keep) {
        if (key in row && !(key in shaped)) shaped[key] = row[key];
      }
      return shaped;
    };
  }

  /**
   * TPT polymorphic: each row as the subclass its discriminator names, with
   * that subclass's prefixed columns under their bare names — through
   * ResultTransformer, so `@Column({ name })` / NamingStrategy columns map
   * to their properties and transformers apply, as find() on the root.
   */
  private deserializeTPTPolymorphic(rows: any[]): any[] {
    const hierarchy = joinedSourceContext(this.em);
    return ResultTransformerFactory.create().toTPTPolymorphicEntities(
      this.entity,
      { results: rows } as any,
      this.discriminatorMap!,
      this.discriminatorColumnName!,
      this.tptChildPrefixMap!,
      undefined,
      hierarchy ? joinedRootKeys(hierarchy, this.entity) : undefined,
    );
  }
}
