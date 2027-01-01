/* eslint-disable @typescript-eslint/no-explicit-any */
import { types } from "util";
import { ClazzType } from "../../utils";
import { Sql } from "../../utils/sqlTag";
import { TransactionSessionManager } from "../../dialects/TransactionSessionManager";
import { MetadataContext } from "../../metadata/MetadataContext";
import { MetadataLayerRegistry } from "../../scanner/MetadataScanner";
import type { EntityManagerInternals } from "../EntityManagerInternals";
import { relationTreeKey, type RelationTree } from "../RelationTree";
import type { RelationCountSpec } from "../RelationCount";
import { isRelationFilter } from "../WhereResolver";
import { relationFilterTargetOf } from "../RelationWhereFilter";
import type { ReferentialAction } from "../../types/ReferentialAction";
import { CalendarDay } from "../../utils/CalendarDay";

/**
 * Per-query cache request, accepted by `FindOption.cache` and
 * `SelectQueryBuilder.cache()`.
 *
 * - `true`     → cache with the connection-level default TTL
 * - `number`   → cache with that TTL in milliseconds
 * - `{ ttl, tag }` → TTL override plus a user tag for manual invalidation
 *   via `em.queryCache?.invalidate(tag)`
 */
export type QueryCacheOption =
  | boolean
  | number
  | { ttl?: number; tag?: string };

/**
 * Pluggable storage backend for the query result cache.
 *
 * Implementations may be synchronous (the built-in in-memory store) or
 * asynchronous (e.g. Redis). Values are opaque row snapshots produced by the
 * ORM — a store must return exactly what was passed to `set()`.
 *
 * Store failures must be thrown to the caller; the ORM catches them, logs a
 * warning once, and falls through to the database (fail-open).
 */
export interface QueryCacheStore {
  /** Returns the stored value, or `undefined` on miss/expiry. */
  get(key: string): unknown | undefined | Promise<unknown | undefined>;
  /** Stores `value` under `key` for `ttlMs`, indexed by `tags`. */
  set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags: readonly string[],
  ): void | Promise<void>;
  /** Drops every entry indexed under any of `tags`. */
  invalidateTags(tags: readonly string[]): void | Promise<void>;
  /** Drops every entry. */
  clear(): void | Promise<void>;
  /** Optional: current entry count (surfaced via `QueryResultCache.stats`). */
  size?(): number;
}

/** Connection-level cache configuration (`register({ cache: {...} })`). */
export interface QueryCacheOptions {
  /** Default TTL in milliseconds for `cache: true` queries. Default: 1000. */
  ttl?: number;
  /** Max entries held by the built-in in-memory store. Default: 1000. */
  maxEntries?: number;
  /** Custom storage backend. Defaults to the in-memory LRU store. */
  store?: QueryCacheStore;
}

/** Hit/miss counters and (when the store reports it) the entry count. */
export interface QueryCacheStats {
  hits: number;
  misses: number;
  entries?: number;
}

export const DEFAULT_QUERY_CACHE_TTL = 1000;
export const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 1000;

const TABLE_TAG_PREFIX = "t:";
const USER_TAG_PREFIX = "u:";

interface InMemoryEntry {
  value: unknown;
  expiresAt: number;
  tags: readonly string[];
}

/** A cache miss being fetched from the database, not yet stored. */
interface InFlightRead {
  readonly tags: readonly string[];
  /** Set when an invalidation of any of `tags` runs before the read is stored. */
  stale: boolean;
}

/** Invalidation held back until the transaction it ran in ends. */
interface HeldInvalidation {
  readonly tags: Set<string>;
  /** A `clear()` ran in the transaction: drop everything at its end. */
  all: boolean;
}

/** What the registered entities say about the tables, for one metadata view. */
interface TableGraph {
  /** The entity list this was built from: `register()` replaces the list. */
  readonly entities: readonly ClazzType<any>[];
  /** Tags of the entity and join tables, by lower-cased table name. */
  readonly tagsByWord: Map<string, string[]>;
  /** The tables whose name is not a single word, as `[lower-cased name, tag]`. */
  readonly otherNames: Array<readonly [name: string, tag: string]>;
  /** For each entity, the entities whose rows its foreign keys make the database change. */
  readonly dependents: Map<ClazzType<any>, Set<ClazzType<any>>>;
  /** For each entity, the join tables that reference it. */
  readonly joinTables: Map<ClazzType<any>, Set<string>>;
}

/**
 * Default `QueryCacheStore`: a per-EntityManager in-memory LRU with lazy TTL
 * expiry and tag-indexed invalidation. Entry count is bounded by
 * `maxEntries`; there is no byte-size accounting.
 */
export class InMemoryQueryCacheStore implements QueryCacheStore {
  private readonly entries = new Map<string, InMemoryEntry>();
  private readonly tagIndex = new Map<string, Set<string>>();

  constructor(
    private readonly maxEntries: number = DEFAULT_QUERY_CACHE_MAX_ENTRIES,
  ) {}

  get(key: string): unknown | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.remove(key, entry);
      return undefined;
    }
    // Refresh recency: Map preserves insertion order, so re-inserting moves
    // the entry to the tail and eviction always takes the head (the LRU).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags: readonly string[],
  ): void {
    const prev = this.entries.get(key);
    if (prev) this.remove(key, prev);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.remove(oldestKey, this.entries.get(oldestKey)!);
    }
    const entry: InMemoryEntry = {
      value,
      expiresAt: Date.now() + ttlMs,
      tags: [...tags],
    };
    this.entries.set(key, entry);
    for (const tag of entry.tags) {
      let keys = this.tagIndex.get(tag);
      if (!keys) this.tagIndex.set(tag, (keys = new Set()));
      keys.add(key);
    }
  }

  invalidateTags(tags: readonly string[]): void {
    for (const tag of tags) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      for (const key of [...keys]) {
        const entry = this.entries.get(key);
        if (entry) this.remove(key, entry);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.tagIndex.clear();
  }

  size(): number {
    return this.entries.size;
  }

  private remove(key: string, entry: InMemoryEntry): void {
    this.entries.delete(key);
    for (const tag of entry.tags) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      keys.delete(key);
      if (keys.size === 0) this.tagIndex.delete(tag);
    }
  }
}

/**
 * A resolved decision to cache one read operation: the TTL, the table tags
 * the stored row sets are indexed under, and the session wrapper that
 * intercepts `session.query()` for the duration of the operation.
 */
export class QueryCachePolicy {
  constructor(
    private readonly cache: QueryResultCache,
    readonly ttl: number,
    readonly tags: readonly string[],
  ) {}

  /**
   * Returns a session whose `query()` serves SELECT row sets from the cache
   * and stores misses. All other statements (SET, transaction control) pass
   * through untouched, as does every non-`query` method — the wrapper
   * delegates via the prototype chain, so it is accepted anywhere a
   * `TransactionSessionManager` is.
   */
  wrapSession(session: TransactionSessionManager): TransactionSessionManager {
    const wrapped = Object.create(session) as TransactionSessionManager;
    (wrapped as any).query = (sqlArg: any) =>
      this.cache.runQuery(this, sqlArg, () => session.query(sqlArg));
    return wrapped;
  }

  /** Row-level cache wrapper for builder-issued queries (`em.query` path). */
  fetchRows<R>(sqlArg: string | Sql, exec: () => Promise<R>): Promise<R> {
    return this.cache.runQuery(this, sqlArg, exec) as Promise<R>;
  }
}

/**
 * Opt-in query result cache.
 *
 * Caches the **raw row sets** a read operation produces — never entity
 * instances. A cache hit replays the stored rows through the normal
 * hydration pipeline, so each call returns fresh entity instances and
 * `afterLoad` subscribers, column transformers, and lazy proxies behave
 * exactly as they do on a database read.
 *
 * Every stored row set is indexed under the tables the operation could read
 * (root entity, inheritance family, eager/requested relations, M2M join
 * tables) and the registered tables its SQL statement names, which covers the
 * joins and subqueries of a query builder. Writes issued through the same EntityManager invalidate those
 * tags — a write inside a transaction when that transaction ends; writes
 * from other processes are only bounded by the TTL.
 *
 * Reads inside an active transaction always bypass the cache — a
 * transaction must observe its own uncommitted writes.
 */
export class QueryResultCache {
  private readonly store: QueryCacheStore;
  private readonly defaultTtl: number;
  private hitCount = 0;
  private missCount = 0;
  private storeErrorWarned = false;
  /**
   * Memo of the tables a read (per relation tree) or a write reaches, per
   * entity and per merged metadata view. The tables follow the entity
   * metadata, not the tenant: every tenant without a metadata layer of its
   * own shares the public view, so the memo grows with the metadata layers
   * rather than with each tenant id that passes through, and a changed
   * layer (a new view) is never served the tables of the old one.
   */
  private readTagsMemo = new WeakMap<object, WeakMap<object, Map<string, string[]>>>();
  private writeTagsMemo = new WeakMap<object, WeakMap<object, string[]>>();
  private tableGraphMemo = new WeakMap<object, TableGraph>();
  /** Misses between their database read and their store. */
  private readonly inFlight = new Set<InFlightRead>();
  /** Invalidations waiting for the transaction they ran in to end. */
  private readonly held = new WeakMap<TransactionSessionManager, HeldInvalidation>();

  constructor(
    private readonly ctx: EntityManagerInternals,
    options?: QueryCacheOptions,
  ) {
    this.defaultTtl = options?.ttl ?? DEFAULT_QUERY_CACHE_TTL;
    this.store =
      options?.store ??
      new InMemoryQueryCacheStore(
        options?.maxEntries ?? DEFAULT_QUERY_CACHE_MAX_ENTRIES,
      );
  }

  /** Hit/miss counters since this EntityManager was created. */
  get stats(): QueryCacheStats {
    const entries = this.store.size?.();
    return entries === undefined
      ? { hits: this.hitCount, misses: this.missCount }
      : { hits: this.hitCount, misses: this.missCount, entries };
  }

  /**
   * Resolves a `FindOption.cache` request into a policy, or `undefined` when
   * the operation must not be cached (no request, zero TTL, or an ambient
   * transaction is active).
   */
  policyForFind(
    entity: ClazzType<any>,
    option: {
      cache?: QueryCacheOption;
      relations?: RelationTree;
      /** The read's where: relation filters in it read tables of their own. */
      where?: unknown;
      /** The read's `withCount`: each count reads the counted relation's tables. */
      counts?: readonly RelationCountSpec[];
    },
  ): QueryCachePolicy | undefined {
    const normalized = this.normalizeOption(option.cache);
    if (!normalized) return undefined;
    if (this.ctx.ambientSession()) return undefined;
    const tags = new Set<string>(this.collectReadTags(entity, option.relations));
    for (const tag of this.collectFilterTags(entity, option.where, option.relations, option.counts)) {
      tags.add(tag);
    }
    const list = [...tags];
    if (normalized.tag) list.push(USER_TAG_PREFIX + normalized.tag);
    return new QueryCachePolicy(this, normalized.ttl, list);
  }

  /**
   * Resolves a `SelectQueryBuilder.cache()` request. Tags cover the root
   * entity and the joins it selects from; the tables of its other joins and
   * its subqueries are read from the SQL when the rows are stored.
   */
  policyForBuilder(
    root: ClazzType<any>,
    joined: readonly ClazzType<any>[],
    option: QueryCacheOption | undefined,
  ): QueryCachePolicy | undefined {
    const normalized = this.normalizeOption(option);
    if (!normalized) return undefined;
    if (this.ctx.ambientSession()) return undefined;
    const tags = new Set<string>(this.collectReadTags(root, undefined));
    for (const entity of joined) {
      for (const tag of this.collectReadTags(entity, undefined)) {
        tags.add(tag);
      }
    }
    const list = [...tags];
    if (normalized.tag) list.push(USER_TAG_PREFIX + normalized.tag);
    return new QueryCachePolicy(this, normalized.ttl, list);
  }

  /**
   * Serves one SQL statement through the cache: SELECT/WITH row sets are
   * looked up and stored; everything else executes directly. Store failures
   * are logged once and fall through to the database.
   */
  async runQuery(
    policy: QueryCachePolicy,
    sqlArg: string | Sql,
    exec: () => Promise<any>,
  ): Promise<any> {
    const text = typeof sqlArg === "string" ? sqlArg : sqlArg.sql;
    if (!/^\s*(select|with)\b/i.test(text)) return exec();
    const values = typeof sqlArg === "string" ? [] : sqlArg.values;
    const key = this.buildKey(text, values);

    try {
      const hit = await this.store.get(key);
      if (hit !== undefined) {
        this.hitCount++;
        // Clone on the way out: the pipeline mutates rows in place (boolean
        // coercion, NamingStrategy remapping), so shared snapshots would rot.
        return cloneSnapshot(hit);
      }
    } catch (e) {
      this.warnStoreError(e);
    }

    this.missCount++;
    const tags = [...new Set([...policy.tags, ...this.collectStatementTags(text)])];
    const read: InFlightRead = { tags, stale: false };
    this.inFlight.add(read);
    let result: any;
    try {
      result = await exec();
    } finally {
      this.inFlight.delete(read);
    }
    // An invalidation of these tables ran while the rows were being read:
    // they may predate it, and storing them now would outlive it.
    if (read.stale) return result;
    const snapshot = this.snapshotRows(result);
    if (snapshot !== undefined) {
      try {
        await this.store.set(key, snapshot, policy.ttl, tags);
      } catch (e) {
        this.warnStoreError(e);
      }
    }
    return result;
  }

  /**
   * Drops every cached row set that could contain rows from tables the
   * given entity's writes can reach (its own tables, inheritance family,
   * child tables via one-to-many/one-to-one or a foreign key that changes
   * them, and M2M join tables). Called
   * by every EntityManager write path once it settles, succeeded or failed.
   *
   * `session` is the transaction the write ran in. While it is open the
   * tags are held and dropped when it ends — after COMMIT and after
   * ROLLBACK alike. Until then a read outside the transaction can fill an
   * entry from the rows the transaction is replacing (PostgreSQL, MySQL:
   * stale once it commits; SQLite's shared connection holds that read until
   * the transaction ends); dropping at the write itself would leave that
   * entry alive until its TTL.
   */
  async invalidateEntity(
    entity: ClazzType<any>,
    session?: TransactionSessionManager,
  ): Promise<void> {
    let tags: string[];
    try {
      tags = this.collectWriteTags(entity);
    } catch (e) {
      this.warnStoreError(e);
      return;
    }
    if (session?.isTransactionActive) {
      this.holdUntilTransactionEnd(session, tags);
      return;
    }
    await this.dropTags(tags);
  }

  /**
   * Manual invalidation. Accepts entity classes (invalidates their write
   * closure) and strings (invalidates both the table tag and the user tag
   * of that name). Inside a transaction it runs now and again when the
   * transaction ends.
   */
  async invalidate(
    ...targets: Array<ClazzType<any> | string>
  ): Promise<void> {
    const tags: string[] = [];
    for (const target of targets) {
      if (typeof target === "string") {
        tags.push(TABLE_TAG_PREFIX + target, USER_TAG_PREFIX + target);
      } else {
        tags.push(...this.collectWriteTags(target));
      }
    }
    if (tags.length === 0) return;
    await this.dropTags(tags);
    const session = this.ctx.ambientSession();
    if (session?.isTransactionActive) this.holdUntilTransactionEnd(session, tags);
  }

  /**
   * Drops every cached row set. Inside a transaction it runs now and again
   * when the transaction ends.
   */
  async clear(): Promise<void> {
    await this.dropAll();
    const session = this.ctx.ambientSession();
    if (session?.isTransactionActive) this.holdUntilTransactionEnd(session, "all");
  }

  /**
   * Lets go of what this cache holds in memory: the table memos and, when
   * the store is the built-in in-memory one, its row sets.
   * `propagateShutdown()` calls it. A custom store is left as it is — it may
   * be shared with other processes, and the application owns it. The cache
   * keeps working afterwards; it starts empty.
   */
  releaseMemory(): void {
    this.readTagsMemo = new WeakMap();
    this.writeTagsMemo = new WeakMap();
    this.tableGraphMemo = new WeakMap();
    if (this.store instanceof InMemoryQueryCacheStore) {
      this.markInFlightStale(undefined);
      this.store.clear();
    }
  }

  // ── Internals ────────────────────────────────────────────────

  private async dropTags(tags: readonly string[]): Promise<void> {
    if (tags.length === 0) return;
    this.markInFlightStale(tags);
    try {
      await this.store.invalidateTags(tags);
    } catch (e) {
      this.warnStoreError(e);
    }
  }

  private async dropAll(): Promise<void> {
    this.markInFlightStale(undefined);
    try {
      await this.store.clear();
    } catch (e) {
      this.warnStoreError(e);
    }
  }

  /** Keeps reads of the dropped tables (all reads for `undefined`) out of the store. */
  private markInFlightStale(tags: readonly string[] | undefined): void {
    if (this.inFlight.size === 0) return;
    const dropped = tags ? new Set(tags) : undefined;
    for (const read of this.inFlight) {
      if (!dropped || read.tags.some((tag) => dropped.has(tag))) read.stale = true;
    }
  }

  /**
   * Collects `tags` (or a full clear) for `session` and drops them once,
   * from a single transaction-end callback, however many writes the
   * transaction made. `commit()` / `rollback()` await the drop, so an
   * awaited `em.transaction()` returns with the cache already consistent.
   */
  private holdUntilTransactionEnd(
    session: TransactionSessionManager,
    tags: readonly string[] | "all",
  ): void {
    let held = this.held.get(session);
    if (!held) {
      const entry: HeldInvalidation = { tags: new Set(), all: false };
      this.held.set(session, entry);
      session.onTransactionEnd(() => {
        this.held.delete(session);
        return entry.all ? this.dropAll() : this.dropTags([...entry.tags]);
      });
      held = entry;
    }
    if (tags === "all") {
      held.all = true;
    } else {
      for (const tag of tags) held.tags.add(tag);
    }
  }

  private normalizeOption(
    option: QueryCacheOption | undefined,
  ): { ttl: number; tag?: string } | undefined {
    if (!option) return undefined;
    if (option === true) return { ttl: this.defaultTtl };
    if (typeof option === "number") {
      return option > 0 ? { ttl: option } : undefined;
    }
    const ttl = option.ttl ?? this.defaultTtl;
    return ttl > 0 ? { ttl, tag: option.tag } : undefined;
  }

  /**
   * Cache-key namespace: everything that changes which physical rows the
   * same SQL text can see. The tenant component is what keeps
   * search_path-based schema tenancy from ever serving one tenant's rows
   * to another — the SQL text is identical across tenants there.
   */
  private namespace(): string {
    const tenant = MetadataContext.getCurrentTenant();
    return `${this.ctx.getDbType() ?? ""}|${this.ctx.getConnectionName()}|${
      this.ctx.getSchema() ?? ""
    }|${tenant}`;
  }

  /**
   * Plain string key: namespace, SQL text, and serialized binds joined with
   * NUL separators. Deliberately not hashed — hashing costs more than the
   * Map lookup it would save, and a custom store that needs short keys
   * (e.g. Redis) can hash on its own side.
   */
  private buildKey(text: string, values: readonly unknown[]): string {
    return (
      this.namespace() + "\u0000" + text + "\u0000" + serializeBindValues(values)
    );
  }

  /**
   * Immutable snapshot of a query result. Only the row arrays are kept:
   * driver-specific extras (`fields`, insert metadata) may carry
   * non-cloneable values and are never read by the SELECT pipeline.
   * Returns `undefined` when the result is not cacheable.
   */
  private snapshotRows(result: unknown): unknown {
    try {
      if (Array.isArray(result)) return cloneRows(result);
      if (
        result !== null &&
        typeof result === "object" &&
        Array.isArray((result as any).results)
      ) {
        return { results: cloneRows((result as any).results) };
      }
    } catch {
      // Rows carried values no clone can take (e.g. functions) — skip
      // caching this one.
    }
    return undefined;
  }

  /**
   * The tables of the registered entities, read off their metadata: which
   * names a statement can mention, and which rows the database changes on
   * its own when a referenced row is written.
   */
  private tableGraph(): TableGraph {
    const view = MetadataLayerRegistry.getInstance().resolveAll() as object;
    const entities = safeCall(() => this.ctx.getEntities()) ?? [];
    const memoized = this.tableGraphMemo.get(view);
    if (memoized?.entities === entities) return memoized;

    const graph: TableGraph = {
      entities,
      tagsByWord: new Map(),
      otherNames: [],
      dependents: new Map(),
      joinTables: new Map(),
    };
    const resolver = this.ctx.getResolver();
    const names = new Set<string>();
    const relate = <V>(index: Map<ClazzType<any>, Set<V>>, target: ClazzType<any> | undefined, value: V) => {
      if (!target) return;
      const values = index.get(target);
      if (values) values.add(value);
      else index.set(target, new Set([value]));
    };

    for (const entity of entities) {
      this.addEntityTables(entity, names);
      for (const rel of safeCall(() => resolver.resolveManyToOneMetadata(entity)) ?? []) {
        if (!changesReferencingRow(rel.option)) continue;
        relate(graph.dependents, safeCall(() => rel.getMappingEntity() as ClazzType<any>), entity);
      }
      for (const rel of safeCall(() => resolver.resolveOneToOneMetadata(entity)) ?? []) {
        if (!changesReferencingRow(rel.option)) continue;
        relate(graph.dependents, safeCall(() => rel.getRelatedEntity() as ClazzType<any>), entity);
      }
      for (const rel of safeCall(() => resolver.resolveManyToManyMetadata(entity)) ?? []) {
        const joinTable = safeCall(() => resolver.resolveManyToManyJoinTable(rel))?.joinTableName;
        if (!joinTable) continue;
        names.add(joinTable);
        relate(graph.joinTables, safeCall(() => rel.getRelatedEntity() as ClazzType<any>), joinTable);
      }
    }
    for (const name of names) {
      const key = name.toLowerCase();
      const tag = TABLE_TAG_PREFIX + name;
      if (key.match(WORD)?.[0] !== key) {
        graph.otherNames.push([key, tag]);
        continue;
      }
      const tags = graph.tagsByWord.get(key);
      if (tags) tags.push(tag);
      else graph.tagsByWord.set(key, [tag]);
    }
    this.tableGraphMemo.set(view, graph);
    return graph;
  }

  /**
   * Tags for the registered tables a statement names, wherever it names them:
   * a join, a subquery, a CTE, a raw fragment. It compares words, not parsed
   * SQL, so a column or a string that spells a table's name adds that table
   * too. That only drops the entry more often than needed.
   */
  private collectStatementTags(text: string): Set<string> {
    const { tagsByWord, otherNames } = this.tableGraph();
    const tags = new Set<string>();
    if (tagsByWord.size === 0 && otherNames.length === 0) return tags;
    const statement = text.toLowerCase();
    for (const word of statement.match(WORD) ?? []) {
      for (const tag of tagsByWord.get(word) ?? []) tags.add(tag);
    }
    for (const [name, tag] of otherNames) {
      if (statement.includes(name)) tags.add(tag);
    }
    return tags;
  }

  private collectReadTags(
    entity: ClazzType<any>,
    relations: RelationTree | undefined,
  ): string[] {
    const memoKey = relationTreeKey(relations);
    const view = MetadataLayerRegistry.getInstance().resolveAll() as object;
    let perView = this.readTagsMemo.get(view);
    let perEntity = perView?.get(entity);
    const memoized = perEntity?.get(memoKey);
    if (memoized) return [...memoized];

    const tables = new Set<string>();
    const visited = new Set<ClazzType<any>>();
    this.visitReadClosure(entity, relations, tables, visited);
    const tags = [...tables].map((t) => TABLE_TAG_PREFIX + t);

    if (!perView) this.readTagsMemo.set(view, (perView = new WeakMap()));
    if (!perEntity) perView.set(entity, (perEntity = new Map()));
    perEntity.set(memoKey, tags);
    return [...tags];
  }

  /**
   * Tags for the tables the relation filters of a read touch: every
   * `some` / `none` / `every` / `is` / `isNot` in the read's where and in a
   * relation's own where under `relations`, at any depth, reads the related
   * entity's tables (and a many-to-many join table) through a correlated
   * EXISTS that neither the entity's closure nor the relation tree names.
   */
  private collectFilterTags(
    entity: ClazzType<any>,
    where: unknown,
    relations: RelationTree | undefined,
    counts?: readonly RelationCountSpec[],
  ): string[] {
    const tables = new Set<string>();
    const visited = new Set<ClazzType<any>>([entity]);
    this.visitFilterTargets(entity, where, tables, visited);
    this.visitCountTargets(entity, counts, tables, visited);
    this.visitTreeFilters(entity, relations, tables, visited);
    return [...tables].map((t) => TABLE_TAG_PREFIX + t);
  }

  /**
   * The tables a `withCount` reads: each counted relation's target (and a
   * many-to-many join table), plus whatever the relation filters in its
   * where read.
   */
  private visitCountTargets(
    entity: ClazzType<any>,
    counts: readonly RelationCountSpec[] | undefined,
    tables: Set<string>,
    visited: Set<ClazzType<any>>,
  ): void {
    if (!counts) return;
    const resolver = this.ctx.getResolver();
    for (const count of counts) {
      const target = safeCall(() => relationFilterTargetOf(resolver, entity, count.relation));
      if (!target) continue;
      if (target.joinTableName) tables.add(target.joinTableName);
      this.visitReadClosure(target.entity, undefined, tables, visited);
      this.visitFilterTargets(target.entity, count.where, tables, visited);
    }
  }

  private visitFilterTargets(
    entity: ClazzType<any>,
    where: unknown,
    tables: Set<string>,
    visited: Set<ClazzType<any>>,
  ): void {
    if (!where || typeof where !== "object") return;
    if (Array.isArray(where)) {
      for (const clause of where) this.visitFilterTargets(entity, clause, tables, visited);
      return;
    }
    const resolver = this.ctx.getResolver();
    for (const [key, value] of Object.entries(where as Record<string, unknown>)) {
      if (value === undefined || value === null) continue;
      if (key === "OR" || key === "AND") {
        if (Array.isArray(value)) {
          for (const clause of value) this.visitFilterTargets(entity, clause, tables, visited);
        }
        continue;
      }
      if (key === "NOT") {
        this.visitFilterTargets(entity, value, tables, visited);
        continue;
      }
      if (!isRelationFilter(value)) continue;
      const target = safeCall(() => relationFilterTargetOf(resolver, entity, key));
      if (!target) continue;
      if (target.joinTableName) tables.add(target.joinTableName);
      this.visitReadClosure(target.entity, undefined, tables, visited);
      for (const nested of Object.values(value)) {
        this.visitFilterTargets(target.entity, nested, tables, visited);
      }
    }
  }

  private visitTreeFilters(
    entity: ClazzType<any>,
    relations: RelationTree | undefined,
    tables: Set<string>,
    visited: Set<ClazzType<any>>,
  ): void {
    if (!relations) return;
    const resolver = this.ctx.getResolver();
    for (const node of relations.nodes.values()) {
      const target = safeCall(() => relationFilterTargetOf(resolver, entity, node.name))?.entity;
      if (!target) continue;
      if (node.options?.where !== undefined) {
        this.visitFilterTargets(target, node.options.where, tables, visited);
      }
      this.visitCountTargets(target, node.options?.withCount, tables, visited);
      this.visitTreeFilters(target, node.children, tables, visited);
    }
  }

  /**
   * Tables a find over `entity` can read: its own tables (including the
   * inheritance family), targets of eager relations (recursively — loaders
   * hydrate related entities through the same eager machinery), targets of
   * the requested `relations` at every level of the tree, and the join
   * tables of any traversed many-to-many relation.
   *
   * `visited` stops the walk at an entity already reached by the eager
   * closure; a requested relation tree is followed whatever was visited,
   * because a nested level can name a relation the eager walk skipped.
   */
  private visitReadClosure(
    entity: ClazzType<any>,
    relations: RelationTree | undefined,
    tables: Set<string>,
    visited: Set<ClazzType<any>>,
  ): void {
    if (visited.has(entity) && !relations) return;
    visited.add(entity);
    this.addEntityTables(entity, tables);

    const resolver = this.ctx.getResolver();
    const requested = (name: string) => relations?.nodes.has(name) === true;
    const follow = (target: ClazzType<any> | undefined, name?: string) => {
      if (!target) return;
      const nested = name ? relations?.nodes.get(name)?.children : undefined;
      if (nested && nested.names.length > 0) {
        this.visitReadClosure(target, nested, tables, visited);
      } else if (!visited.has(target)) {
        this.visitReadClosure(target, undefined, tables, visited);
      }
    };

    for (const rel of safeCall(() => resolver.resolveManyToOneMetadata(entity)) ?? []) {
      if (rel.option?.eager === true || requested(rel.columnName)) {
        follow(safeCall(() => rel.getMappingEntity() as ClazzType<any>), rel.columnName);
      }
    }
    for (const rel of safeCall(() => resolver.resolveOneToOneMetadata(entity)) ?? []) {
      if (rel.option?.eager === true || requested(rel.propertyKey)) {
        follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>), rel.propertyKey);
      }
    }
    for (const rel of safeCall(() => resolver.resolveOneToManyMetadata(entity)) ?? []) {
      if (requested(rel.propertyKey)) {
        follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>), rel.propertyKey);
      }
    }
    for (const rel of safeCall(() => resolver.resolveManyToManyMetadata(entity)) ?? []) {
      if (requested(rel.propertyKey)) {
        const joinInfo = safeCall(() => resolver.resolveManyToManyJoinTable(rel));
        if (joinInfo?.joinTableName) tables.add(joinInfo.joinTableName);
        follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>), rel.propertyKey);
      }
    }
  }

  private collectWriteTags(entity: ClazzType<any>): string[] {
    const view = MetadataLayerRegistry.getInstance().resolveAll() as object;
    let perView = this.writeTagsMemo.get(view);
    const memoized = perView?.get(entity);
    if (memoized) return [...memoized];

    const tables = new Set<string>();
    const visited = new Set<ClazzType<any>>();
    this.visitWriteClosure(entity, tables, visited);
    const tags = [...tables].map((t) => TABLE_TAG_PREFIX + t);

    if (!perView) this.writeTagsMemo.set(view, (perView = new WeakMap()));
    perView.set(entity, tags);
    return [...tags];
  }

  /**
   * Tables a write to `entity` can touch beyond its own: child tables via
   * one-to-many / one-to-one (ORM cascades re-enter the public write APIs
   * and invalidate themselves, but DB-level ON DELETE CASCADE does not),
   * and M2M join tables plus their targets. A child that names its parent
   * without the parent naming it is found from its own foreign key. The whole
   * inheritance family is walked: a foreign key can reference any member.
   * Many-to-one parents are not followed — writing a child never mutates its
   * parent row.
   */
  private visitWriteClosure(
    entity: ClazzType<any>,
    tables: Set<string>,
    visited: Set<ClazzType<any>>,
  ): void {
    if (visited.has(entity)) return;
    visited.add(entity);
    this.addEntityTables(entity, tables);

    const resolver = this.ctx.getResolver();
    const follow = (target: ClazzType<any> | undefined) => {
      if (target) this.visitWriteClosure(target, tables, visited);
    };

    this.inheritanceFamilyOf(entity).forEach(follow);
    const graph = this.tableGraph();
    graph.dependents.get(entity)?.forEach(follow);
    graph.joinTables.get(entity)?.forEach((name) => tables.add(name));

    for (const rel of safeCall(() => resolver.resolveOneToManyMetadata(entity)) ?? []) {
      follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>));
    }
    for (const rel of safeCall(() => resolver.resolveOneToOneMetadata(entity)) ?? []) {
      follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>));
    }
    for (const rel of safeCall(() => resolver.resolveManyToManyMetadata(entity)) ?? []) {
      const joinInfo = safeCall(() => resolver.resolveManyToManyJoinTable(rel));
      if (joinInfo?.joinTableName) tables.add(joinInfo.joinTableName);
      follow(safeCall(() => rel.getRelatedEntity() as ClazzType<any>));
    }
  }

  /** The entity's own table plus its inheritance family's tables. */
  private addEntityTables(
    entity: ClazzType<any>,
    tables: Set<string>,
  ): void {
    const resolver = this.ctx.getResolver();
    for (const member of [entity, ...this.inheritanceFamilyOf(entity)]) {
      const meta = safeCall(() => resolver.resolveEntityMetadata(member));
      if (meta?.name) tables.add(meta.name);
    }
  }

  /** The root of the entity's inheritance hierarchy and every member under it; empty without one. */
  private inheritanceFamilyOf(entity: ClazzType<any>): ClazzType<any>[] {
    const inheritance = this.ctx.getInheritanceResolver();
    if (!safeCall(() => inheritance.getStrategy(entity))) return [];
    const root = safeCall(() => inheritance.getRoot(entity)) ?? entity;
    return [root, ...(safeCall(() => inheritance.getConcreteEntities(root)) ?? [])];
  }

  private warnStoreError(e: unknown): void {
    if (this.storeErrorWarned) return;
    this.storeErrorWarned = true;
    this.ctx
      .getLogger()
      .warn(
        `Query cache store error — falling back to the database (further store errors are suppressed): ${e}`,
      );
  }
}

/** A run of characters an identifier can hold without quotes. */
const WORD = /[\p{L}\p{N}_$]+/gu;

/**
 * Whether a foreign key makes the database change the row that holds it when
 * the referenced row is deleted or its key updated.
 */
function changesReferencingRow(
  option: { onDelete?: ReferentialAction; onUpdate?: ReferentialAction } | undefined,
): boolean {
  return [option?.onDelete, option?.onUpdate].some(
    (action) => action !== undefined && action !== "NO ACTION" && action !== "RESTRICT",
  );
}

function safeCall<R>(fn: () => R): R | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Deterministic serialization of bind values for the cache key. Two values
 * the database can tell apart must not share a key, and JSON writes several
 * of them alike: a Date as its ISO string, `Infinity` and `NaN` as `null`.
 * Those are written as a tagged array, and an array bind is tagged as well,
 * so it cannot spell one of them.
 */
function serializeBindValues(values: readonly unknown[]): string {
  return JSON.stringify(values.map(bindKeyOf), (_key, value) =>
    typeof value === "bigint" ? `\u0001bi:${value.toString()}` : value,
  );
}

function bindKeyOf(value: unknown): unknown {
  if (typeof value === "bigint") return ["bigint", value.toString()];
  if (typeof value === "number" && !Number.isFinite(value)) return ["number", String(value)];
  if (value === undefined) return ["undefined"];
  // On SQLite a statement binds the day of one and the instant of the other.
  if (value instanceof CalendarDay) return ["day", String(value.getTime())];
  if (types.isDate(value)) return ["date", String(value.getTime())];
  if (Array.isArray(value)) return ["array", ...value.map(bindKeyOf)];
  return value;
}

/**
 * Fast snapshot clone for driver row sets. Rows are overwhelmingly flat
 * objects of primitives with the occasional Date/Buffer; hand-rolling those
 * cases is several times cheaper than `structuredClone`, which matters
 * because the clone runs on every cache hit. A value that cannot be copied
 * throws to the caller, which then skips caching.
 */
function cloneRows(rows: readonly any[]): any[] {
  const out = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== "object") {
      out[i] = row;
      continue;
    }
    out[i] = cloneFields(row);
  }
  return out;
}

function cloneFields(source: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const value = cloneValue(source[key]);
    // A json column can hold a "__proto__" key, and assigning that one sets
    // the copy's prototype instead of a property.
    if (key === "__proto__") {
      Object.defineProperty(copy, key, { value, writable: true, enumerable: true, configurable: true });
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

/**
 * Copies one value of a row. A plain object or array (a parsed json or array
 * column) is copied through. A function, or an instance of a class such as a
 * driver type parser returns, throws: a copy would share the closure or lose
 * the methods, so a hit would hand out something a database read does not.
 */
function cloneValue(value: unknown): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
  if (types.isDate(value)) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return value.map(cloneValue);
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return structuredClone(value);
  // Plain: no prototype, or one that is itself the end of the chain
  // (`Object.prototype`, of whichever realm the driver built the value in).
  const prototype = Object.getPrototypeOf(value);
  if (typeof value === "object" && (prototype === null || Object.getPrototypeOf(prototype) === null)) {
    return cloneFields(value as Record<string, unknown>);
  }
  throw new TypeError("Cannot snapshot a row containing a function or a class instance");
}

/** Clone a stored snapshot (array or `{ results }`) for one cache hit. */
function cloneSnapshot(snapshot: unknown): unknown {
  if (Array.isArray(snapshot)) return cloneRows(snapshot);
  return { results: cloneRows((snapshot as { results: any[] }).results) };
}
