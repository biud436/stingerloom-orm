/* eslint-disable @typescript-eslint/no-explicit-any */
import { AsyncLocalStorage } from "async_hooks";
import { ClazzType } from "../../../utils";
import { Logger } from "../../../utils/Logger";
import { FindOption } from "../../../dialects/FindOption";
import { PluginContext } from "../PluginContext";
import { TrackedEntry, InsertEntry, DeleteEntry, PersistEntry, QueuedDelete } from "./BufferEntry";
import {
  BufferPreviewEntry, BufferFlushResult, BufferPluginOptions, BufferChangeset,
  ChangeTrackingPolicy, FlushMode,
  FlushEventType, FlushEventListener,
  BulkUpdateEntry, BulkDeleteEntry,
  ResolvedBufferOptions,
  resolveCascadeOptions,
} from "./BufferPreview";
import { BufferStrategy, SnapshotStrategy, deepEquals } from "./BufferStrategy";
import { EntityState } from "./EntityUnitState";
import {
  sortForInsert, sortForDelete, buildTopologicalIndexMap, classesReferencing, sortByIndex,
} from "./DependencyGraph";
import {
  assignedCollections, snapshotCollections, counterpartSnapshot, diffCollection, readLoadedRelationValue,
  fkWriteKeysFromManyToOne,
} from "./CollectionTracker";
import { hasCascade } from "../../../types/CascadeType";
import type { CollectionSnapshot, CollectionDiff } from "./CollectionTracker";
import { MANY_TO_ONE_TOKEN } from "../../../decorators/ManyToOne";
import { ONE_TO_MANY_TOKEN } from "../../../decorators/OneToMany";
import { ONE_TO_ONE_TOKEN } from "../../../decorators/OneToOne";
import { MANY_TO_MANY_TOKEN } from "../../../decorators/ManyToMany";
import { createPersistentCollection } from "./PersistentCollection";
import { IdentityMapManager } from "./IdentityMapManager";
import { CascadeProcessor } from "./CascadeProcessor";
import type { PreviewRun, ReparentedChildren } from "./CascadeProcessor";
import { FlushExecutor } from "./FlushExecutor";
import { EntityValidator } from "../../EntityValidator";
import { EntityNotFoundError } from "../../../errors/EntityNotFoundError";
import { InvalidQueryError } from "../../../errors/InvalidQueryError";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import { InstanceState } from "./InstanceState";
import { LazyRelationInjector } from "./LazyRelationInjector";
import { byTenant, inTenantOf, type InTenant, type TenantContext } from "./TenantContext";
import { ambientSessionFor } from "../../../decorators/Transactional";
import { MetadataContext } from "../../../metadata/MetadataContext";
import { renderCriteria } from "../../entity-manager/CompositeKey";
import { parseRelationsOption, type RelationTree, type RelationTreeNode } from "../../RelationTree";
import { isNotFound } from "../../LazyLoader";
import { rowClassOf } from "../../rowClass";
import { onOwnTable } from "../../entity-manager/own-table";
import { rollbackToSavepoint } from "../../../dialects/rollbackFailure";
import { beforeRetry, mayRetry } from "../../../dialects/transactionRetry";
import type { TransactionSessionManager } from "../../../dialects/TransactionSessionManager";
import type { EntityManager } from "../../EntityManager";

/**
 * Sentinel snapshot value used by merge() to force a detached instance's
 * defined columns to diff as changed. It is a unique Symbol, so `deepEquals`
 * never reports it equal to a real column value — guaranteeing an UPDATE of
 * exactly the columns the detached instance carries.
 */
const MERGE_DIRTY_SENTINEL = Symbol("stingerloom.buffer.mergeDirty");

/** Whether the options a read gives a collection leave some of its rows out. */
function isReadInPart(node: RelationTreeNode | undefined): boolean {
  const { where, take, skip } = node?.options ?? {};
  return where !== undefined || take !== undefined || skip !== undefined;
}

/** The error a buffer method throws for an instance it does not track. */
function notTracked(method: string, instance: any): OrmError {
  return new OrmError(
    OrmErrorCode.BUFFER_NOT_TRACKED,
    `Cannot ${method}: instance of "${instance?.constructor?.name}" is not tracked.`,
    `Load the instance through this buffer (find/findOne/getReference) or track() it first.`,
  );
}

/** An instance's state when a flush starts, kept to undo that flush. */
interface PreFlushColumnState {
  columns: Record<string, any>;
  foreignKeys: Map<string, PropertyDescriptor | undefined>;
  /** Puts back what a cascade goes by when it writes an instance the buffer released. */
  restoreReleased: () => void;
}

/** A tracked entry as a flush found it, kept to undo that flush on failure. */
interface PreFlushTracked {
  instance: any;
  entry: TrackedEntry;
  key: string;
  state: string | undefined;
  snapshot: TrackedEntry["snapshot"];
  collectionSnapshots: TrackedEntry["collectionSnapshots"];
  explicitDirty: boolean | undefined;
  /** A `getReference()` stub that was not hydrated. */
  stub: boolean;
}

/** Queued work, with the tenant context it was queued in. */
type Queued<T> = T & InTenant;

/** The work one flush writes, and the state it found. */
interface FlushRun {
  result: BufferFlushResult;
  inserts: Queued<InsertEntry>[];
  deletes: Queued<QueuedDelete>[];
  persists: Queued<PersistEntry>[];
  bulkUpdates: Queued<BulkUpdateEntry>[];
  bulkDeletes: Queued<BulkDeleteEntry>[];
  columns: Map<any, PreFlushColumnState>;
  tracking: PreFlushTracked[];
  /** The instances `remove()` had taken out. */
  removed: Set<any>;
}

/** The flush the current code runs in, and the one that flush runs in. */
interface FlushScope {
  buffer: WriteBuffer;
  running: boolean;
  outer?: FlushScope;
}

const flushScopes = new AsyncLocalStorage<FlushScope>();

/** Takes `written` off `queue`, leaving what was queued since. */
function dequeue<T>(queue: T[], written: readonly T[]): void {
  const done = new Set(written);
  const left = queue.filter((item) => !done.has(item));
  queue.length = 0;
  for (const item of left) queue.push(item);
}

/** Puts `taken` back at the head of `queue`, ahead of what was queued since. */
function requeue<T>(queue: T[], taken: readonly T[]): void {
  dequeue(queue, taken);
  const since = queue.splice(0);
  for (const item of [...taken, ...since]) queue.push(item);
}

/**
 * WriteBuffer — buffers entity writes and flushes them in a single transaction.
 *
 * Maintains an Identity Map scoped to this WriteBuffer instance:
 * the same database row (identified by entity class + PK) is always
 * represented by the same object reference. This prevents duplicate
 * tracking and conflicting updates on flush().
 *
 * Created via `em.buffer()` after installing the buffer plugin.
 *
 * This class is a thin facade that delegates to:
 * - IdentityMapManager: identity map, entity metadata helpers
 * - CascadeProcessor: cascade insert/update/delete propagation
 * - FlushExecutor: batch DML, bulk ops, flush events
 * - LazyRelationInjector: lazy proxy injection for all relation types
 */
export class WriteBuffer {
  private static readonly logger = new Logger("WriteBuffer");
  private readonly trackedEntries = new Map<any, TrackedEntry>();
  // PK-only stubs created by getReference(): registered in the identity map but
  // NOT yet hydrated. findOne() must treat a stub as a cache miss and load it
  // from the DB (then hydrate it in place) instead of returning the stub.
  private readonly referenceStubs = new WeakSet<object>();
  // The tracked entry of an instance remove() took off tracking, kept until
  // its DELETE runs: persist() before then cancels the DELETE and tracks the
  // instance again against the values it was loaded with, so the edits made
  // before or after remove() are still written.
  private removedEntries = new WeakMap<object, TrackedEntry>();
  private readonly insertQueue: Queued<InsertEntry>[] = [];
  private readonly deleteQueue: Queued<QueuedDelete>[] = [];
  private readonly persistQueue: Queued<PersistEntry>[] = [];
  private readonly bulkUpdateQueue: Queued<BulkUpdateEntry>[] = [];
  private readonly bulkDeleteQueue: Queued<BulkDeleteEntry>[] = [];
  private readonly strategy: BufferStrategy;
  private readonly ctx: PluginContext;
  private readonly options: ResolvedBufferOptions;
  private readonly flushMode: FlushMode;
  private readonly changeTracking: ChangeTrackingPolicy;
  private readonly flushListeners = new Map<FlushEventType, FlushEventListener[]>();
  /** Settles when the flush that runs now is over. */
  private flushing: Promise<void> | null = null;
  /** The auto-flush that runs now, and the transaction it joined. */
  private autoFlushing: { session: unknown; done: Promise<unknown> } | null = null;
  /** The open transactions that may run again and have used this buffer. */
  private readonly attempts = new Set<TransactionSessionManager>();
  /** Parent buffer for nested UoW (savepoint) */
  private readonly parent?: WriteBuffer;

  // ── Sub-modules ──
  private readonly idMap: IdentityMapManager;
  private readonly cascade: CascadeProcessor;
  private readonly flushExec: FlushExecutor;
  private readonly lazyInjector: LazyRelationInjector;

  constructor(
    ctx: PluginContext,
    options: BufferPluginOptions = {},
    parent?: WriteBuffer,
  ) {
    this.ctx = ctx;
    this.parent = parent;
    this.strategy = new SnapshotStrategy();
    const resolvedCascade = resolveCascadeOptions(options.cascade);
    this.options = {
      retainAfterFlush: options.retainAfterFlush ?? true,
      cascade: resolvedCascade,
      orphanRemoval: options.orphanRemoval ?? false,
      manyToManySync: options.manyToManySync ?? resolvedCascade.persist,
      autoFlush: options.autoFlush ?? false,
      flushMode: options.flushMode ?? (options.autoFlush ? FlushMode.AUTO : FlushMode.MANUAL),
      onFlush: options.onFlush ?? (() => {}),
      batchInsert: options.batchInsert ?? false,
      batchUpdate: options.batchUpdate ?? false,
      changeTracking: options.changeTracking ?? ChangeTrackingPolicy.DEFERRED_IMPLICIT,
      logging: options.logging ?? false,
      maxIdentityMapSize: options.maxIdentityMapSize,
      validateBeforeFlush: options.validateBeforeFlush ?? false,
    };
    this.flushMode = this.options.flushMode;
    this.changeTracking = this.options.changeTracking;

    if (this.options.logging) {
      this.log("buffer created", {
        flushMode: this.flushMode,
        changeTracking: this.changeTracking,
        cascade: this.options.cascade,
        batchInsert: this.options.batchInsert,
        batchUpdate: this.options.batchUpdate,
      });
    }

    // Initialize sub-modules
    this.idMap = new IdentityMapManager(ctx);
    this.idMap.setMaxSize(options.maxIdentityMapSize);
    this.idMap.setTrackedEntries(this.trackedEntries, this.strategy);
    this.cascade = new CascadeProcessor(ctx, this.idMap, this.options);
    this.flushExec = new FlushExecutor(
      ctx, this.idMap, this.cascade, this.options, this.strategy, this.flushListeners,
    );
    // CascadeProcessor is constructed before FlushExecutor but needs its
    // event/version/timestamp helpers when it UPDATEs a tracked child.
    this.cascade.attachFlushHooks(this.flushExec);
    this.lazyInjector = new LazyRelationInjector(
      ctx, this.idMap, this.resolveIdentity.bind(this),
      this.captureLoadedCollectionSnapshot.bind(this),
      this.captureLoadedCounterpart.bind(this),
    );
  }

  /**
   * Records the row a lazy load found on the inverse side of a `@OneToOne`
   * as the baseline of that relation. A row assigned while the load ran is
   * a change against it.
   */
  private captureLoadedCounterpart(instance: any, propertyKey: string, value: any): void {
    const entry = this.trackedEntries.get(instance);
    if (!entry) return;
    const rel = this.cascade.savedCounterparts(entry.entity).find((r) => r.property === propertyKey);
    if (!rel) return;
    const loaded = counterpartSnapshot(rel, value);
    entry.collectionSnapshots = [
      ...(entry.collectionSnapshots ?? []).filter((s) => s.propertyKey !== propertyKey),
      loaded,
    ];
    this.noteLoaded(instance, [loaded]);
  }

  /** The baselines of the collections and cascading inverse `@OneToOne` relations of `instance`. */
  private baselinesOf(instance: any, entityClass: ClazzType<any>): CollectionSnapshot[] {
    return snapshotCollections(instance, entityClass, this.cascade.savedCounterparts(entityClass));
  }

  /**
   * Takes what the relations of `entry` hold now as their next baselines, and
   * returns what puts them in place. A relation loaded in between keeps the
   * baseline of that load.
   */
  private nextBaselines(entry: TrackedEntry): () => void {
    const before = new Set(entry.collectionSnapshots);
    const next = this.baselinesOf(entry.instance, entry.entity);
    return () => {
      const loaded = (entry.collectionSnapshots ?? []).filter((snapshot) => !before.has(snapshot));
      const known = new Set(loaded.map((snapshot) => snapshot.propertyKey));
      entry.collectionSnapshots = [...next.filter((snapshot) => !known.has(snapshot.propertyKey)), ...loaded];
    };
  }

  /**
   * Capture a collection's baseline snapshot the moment its lazy proxy
   * materializes.
   *
   * track() snapshots collections eagerly, but it runs BEFORE lazy proxies are
   * injected — so an unloaded (proxy) O2M/M2M collection has no snapshot
   * baseline. Without one, the flush collection-diff step skips the property
   * entirely and a later add/remove on the loaded collection is silently
   * dropped. Recording the baseline here (from the freshly loaded items) lets
   * the diff detect those mutations.
   */
  private captureLoadedCollectionSnapshot(instance: any, propertyKey: string): void {
    this.partialCollections.get(instance)?.delete(propertyKey);
    const entry = this.trackedEntries.get(instance);
    if (!entry) return;
    // The property now holds the loaded array, so snapshotCollections captures
    // exactly the loaded items as the originalItems baseline.
    const snaps = this.baselinesOf(instance, entry.entity);
    const match = snaps.find((s) => s.propertyKey === propertyKey);
    if (!match) return;
    const existing = entry.collectionSnapshots ?? [];
    // Only fill the gap left by a lazy load — never clobber a baseline already
    // captured for this property (e.g. an eagerly-loaded collection).
    if (existing.some((s) => s.propertyKey === propertyKey)) return;
    existing.push(match);
    entry.collectionSnapshots = existing;
    this.noteLoaded(instance, [match]);
  }

  /**
   * What was loaded in each open transaction after the first flush in it.
   * Undoing that flush puts the baselines back that it found, and the rows
   * it inserted are gone.
   */
  private readonly loadedSinceFlush =
    new WeakMap<TransactionSessionManager, Array<{ instance: any; loaded: CollectionSnapshot }>>();

  /** Notes the relations just loaded on `instance`, see {@link loadedSinceFlush}. */
  private noteLoaded(instance: any, relations: readonly CollectionSnapshot[]): void {
    const { em } = this.ctx;
    const session = ambientSessionFor(em.getConnectionName(), em);
    const notes = session && this.loadedSinceFlush.get(session);
    for (const loaded of notes ? relations : []) notes!.push({ instance, loaded });
  }

  /**
   * Brings the relations loaded after an undone flush in line with it: each
   * keeps the baseline of its load, and holds none of the `inserted` rows. A
   * cascade would insert those again, although their work is not queued.
   */
  private settleLoadedSince(session: TransactionSessionManager, inserted: ReadonlySet<any>): void {
    for (const { instance, loaded } of this.loadedSinceFlush.get(session) ?? []) {
      const entry = this.trackedEntries.get(instance);
      const property = loaded.propertyKey;
      const own = Object.getOwnPropertyDescriptor(instance, property);
      if (!entry || own?.value === undefined) continue;
      const baselines = entry.collectionSnapshots ?? [];
      const others = baselines.filter((snapshot) => snapshot.propertyKey !== property);
      const gone = [...loaded.originalItems].filter((row) => inserted.has(row));
      if (gone.includes(own.value)) {
        entry.collectionSnapshots = others;
        this.lazyInjector.unload(instance, entry.entity, [property]);
        continue;
      }
      const baseline = baselines.find((snapshot) => snapshot.propertyKey === property) ?? loaded;
      const originalItems = new Set([...baseline.originalItems].filter((row) => !gone.includes(row)));
      entry.collectionSnapshots = [...others, { ...baseline, originalItems }];
      for (const row of Array.isArray(own.value) ? gone : []) {
        const index = own.value.indexOf(row);
        if (index !== -1) own.value.splice(index, 1);
      }
    }
  }

  // ── Entity State ─────────────────────────────────────────────

  /**
   * Returns the current lifecycle state of an entity instance.
   */
  getState(instance: any): EntityState {
    return (this.idMap.stateMap.get(instance) as EntityState) ?? EntityState.DETACHED;
  }

  // ── Tracking ─────────────────────────────────────────────────

  /**
   * Track an existing entity instance for dirty checking.
   * Takes a snapshot of the current column values.
   *
   * If another instance with the same PK is already tracked,
   * throws an error to prevent conflicting updates.
   */
  track(instance: any): this {
    this.enterAttempt();
    if (this.trackedEntries.has(instance)) {
      return this; // idempotent — same reference
    }
    return this.startTracking(instance);
  }

  /** Tracks `instance` against `baseline`, or against its current values. */
  private startTracking(instance: any, baseline?: Record<string, any>): this {

    const entityClass = instance.constructor as ClazzType<any>;
    this.idMap.validateEntity(entityClass);

    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);

    // Identity Map check — prevent two different instances for the same PK
    const key = this.idMap.buildIdentityKey(entityClass, instance, pkColumns);
    const existing = this.idMap.identityMap.get(key);
    if (existing && existing !== instance) {
      throw new OrmError(
        OrmErrorCode.BUFFER_IDENTITY_CONFLICT,
        `Identity conflict: another instance of "${entityClass.name}" with PK (${key}) is already tracked.`,
        `Use the existing tracked instance, or untrack() the old one first.`,
      );
    }

    const snapshot = baseline ?? this.strategy.snapshot(instance, columnNames);
    const collectionSnapshots = this.baselinesOf(instance, entityClass);

    this.trackedEntries.set(instance, {
      entity: entityClass,
      instance,
      snapshot,
      columnNames,
      pkColumns,
      key,
      context: this.idMap.trackedContext(entityClass),
      collectionSnapshots: collectionSnapshots.length > 0 ? collectionSnapshots : undefined,
    });
    this.idMap.identityMap.set(key, instance);
    this.idMap.stateMap.set(instance, EntityState.MANAGED);
    this.idMap.evictIfNeeded((entry) => this.holdsRelationChange(entry));

    if (this.options.logging) this.log("track", { entity: entityClass.name, key });

    return this;
  }

  /**
   * Load a single entity and automatically track it.
   *
   * If an entity with the same PK is already in the Identity Map,
   * returns the existing tracked instance (DB is still queried to
   * confirm the row exists, but the cached reference is returned).
   *
   * Returns `null` if no matching row is found.
   *
   * With `lock`, the row stays locked until the surrounding transaction ends,
   * and an entity tracked before takes the values just read.
   */
  async findOne<T>(
    entity: ClazzType<T>,
    option: FindOption<T> = {},
  ): Promise<T | null> {
    this.enterAttempt();
    // Before the cache is asked: the flush may delete or change the row.
    await this.autoFlushIfNeeded();

    // First-level cache: skip DB for simple PK lookups already in the Identity Map.
    // FlushMode.ALWAYS is excluded — its contract is to always hit the DB.
    if (this.flushMode !== FlushMode.ALWAYS) {
      const cacheKey = this.idMap.tryBuildCacheKey(entity, option);
      if (cacheKey !== null) {
        const cached = this.idMap.identityMap.get(cacheKey);
        // A reference stub (getReference) is PK-only and not hydrated, so it is
        // NOT a valid cache hit — fall through to the DB load, which hydrates it.
        // The instanceof guard covers STI/TPT root-keyed entries: a sibling-type
        // PK lookup must go to the DB (whose discriminator filter answers it),
        // never serve the cached instance of another subtype.
        // Nor does a row that a relation read with `withDeleted` answer it.
        if (
          cached &&
          !this.referenceStubs.has(cached) &&
          cached instanceof entity &&
          !this.idMap.isSoftDeleted(cached)
        ) {
          this.idMap.touch(cacheKey);
          if (this.options.logging) {
            this.log("findOne → cache hit (skip DB)", {
              entity: entity.name, key: cacheKey, identityMapHit: true,
            });
          }
          return cached as T;
        }
      }
    }

    const result = await this.ctx.em.findOne(entity, option);
    if (result === null) {
      if (this.options.logging) this.log("findOne → null", { entity: entity.name });
      return null;
    }
    if (option.lock) this.takeLockedRows(entity, [result]);
    this.takeRelationCounts([result], Object.keys(option.withCount ?? {}), parseRelationsOption(option.relations));
    // Non-canonical reads (partial select / soft-deleted / unscoped) must not
    // create a NEW identity-map entry — a partial or trashed row would poison
    // later canonical PK lookups. Return the already-tracked canonical instance
    // if one exists, otherwise the raw row untracked.
    if (!this.isCanonicalReadOption(option)) {
      return this.mapThroughExisting(entity, result) as T;
    }
    const tracked = this.resolveIdentity(entity, result, parseRelationsOption(option.relations)) as T;
    if (this.options.logging) {
      const { pkColumns } = this.idMap.getColumnInfo(entity);
      const key = this.idMap.buildIdentityKey(entity, result, pkColumns);
      const fromMap = this.idMap.identityMap.get(key) === tracked && tracked !== result;
      this.log("findOne → tracked", { entity: entity.name, key, identityMapHit: fromMap });
    }
    return tracked;
  }

  /**
   * Load multiple entities and automatically track them all.
   *
   * For each result, if an entity with the same PK is already in
   * the Identity Map, the existing tracked instance is used instead.
   *
   * With `lock`, the row stays locked until the surrounding transaction ends,
   * and an entity tracked before takes the values just read.
   */
  async find<T>(
    entity: ClazzType<T>,
    option: FindOption<T> = {},
  ): Promise<T[]> {
    this.enterAttempt();
    await this.autoFlushIfNeeded();
    const results = await this.ctx.em.find(entity, option);
    // Non-canonical reads (partial select / soft-deleted / unscoped) map
    // through the identity map without creating new entries — see findOne().
    const canonical = this.isCanonicalReadOption(option);
    if (option.lock) this.takeLockedRows(entity, results);
    const relations = parseRelationsOption(option.relations);
    this.takeRelationCounts(results, Object.keys(option.withCount ?? {}), relations);
    return results.map((item) =>
      canonical
        ? (this.resolveIdentity(entity, item, relations) as T)
        : (this.mapThroughExisting(entity, item) as T),
    );
  }

  /**
   * Get or create a lightweight reference for an entity by PK.
   *
   * Returns an identity-mapped instance with only PK columns set.
   * Useful for setting FK references without a database roundtrip:
   *
   * ```ts
   * comment.post = buf.getReference(Post, 1);
   * ```
   *
   * If an entity with the same PK is already in the Identity Map,
   * returns the existing tracked instance.
   *
   * The stub is snapshot-tracked with a PK-only baseline, so columns written
   * on it are detected as dirty and flushed as a targeted UPDATE. Relation
   * properties are initialized as lazy proxies — accessing them triggers a DB
   * query and registers the loaded entities in this buffer; FK-dependent
   * relations (@ManyToOne / owning @OneToOne) hydrate the stub's own row
   * first, then load the target.
   *
   * Reading a scalar column the stub has not loaded returns `undefined` —
   * a reference is PK-only until it is hydrated (by `findOne()` with the
   * same PK or by a FK-dependent relation access), matching the reference
   * semantics of other data mappers. It never silently loads on scalar
   * access.
   *
   * A reference to a row that does not exist fails explicitly instead of
   * silently: hydration (relation access / flush verification) throws
   * `EntityNotFoundError`. Flushing a write on a still-unhydrated stub
   * first verifies the row exists (one SELECT, which also hydrates the
   * stub), so the write can never degrade into a 0-row UPDATE that
   * reports success.
   */
  getReference<T>(entityClass: ClazzType<T>, pk: any): T {
    this.enterAttempt();
    this.idMap.validateEntity(entityClass);
    const { pkColumns } = this.idMap.getColumnInfo(entityClass);

    const instance = this.idMap.keyProbe(entityClass, pk);

    // Check identity map — return existing if found
    const key = this.idMap.buildIdentityKey(entityClass, instance, pkColumns);
    const existing = this.idMap.identityMap.get(key);
    if (existing) {
      // Root-keyed inheritance entries may hold a different subtype than the
      // requested class — surface that instead of returning a type lie.
      // Either direction of the hierarchy is fine (a root-class stub can
      // serve a subclass reference and vice versa).
      if (
        !(existing instanceof entityClass) &&
        !((entityClass as any).prototype instanceof (existing as any).constructor)
      ) {
        throw new OrmError(
          OrmErrorCode.BUFFER_IDENTITY_CONFLICT,
          `Identity conflict: the row (${key}) is already tracked as ` +
          `"${(existing as any).constructor?.name}", not "${entityClass.name}".`,
          `Ask for the reference as "${(existing as any).constructor?.name}" or one of its parent classes.`,
        );
      }
      this.idMap.touch(key);
      return existing as T;
    }

    // Snapshot-track the stub with a PK-only baseline: exactly the columns
    // the caller writes on it diff as dirty, so stub writes flush as a
    // targeted UPDATE instead of being silently dropped. Mark it as a
    // reference stub so a later findOne() hydrates it from the DB rather
    // than returning the PK-only instance from the first-level cache.
    this.track(instance);
    this.referenceStubs.add(instance);

    // Inject lazy proxies for relation properties. The stub carries no FK
    // values, so FK-dependent relations hydrate the stub's own row on first
    // access (which also re-baselines the tracked snapshot). A hydration miss
    // means the reference points at a row that does not exist — surface that
    // instead of silently proceeding with an empty stub.
    const hydrateStub = async (): Promise<void> => {
      if (!this.referenceStubs.has(instance)) return; // already hydrated
      const where = this.idMap.buildPkWhere(instance, pkColumns);
      const loaded = await this.idMap.ownRow(this.ctx.em, entityClass, { where: where as any });
      if (!loaded) {
        throw new EntityNotFoundError(
          entityClass.name,
          `getReference(${renderCriteria(where)}) points at a row that does not exist.`,
        );
      }
      this.resolveIdentity(entityClass, loaded);
    };
    this.lazyInjector.injectLazyRelations(instance, entityClass, hydrateStub);

    return instance as T;
  }

  // ── Change Tracking ─────────────────────────────────────────────

  /**
   * Explicitly mark a tracked entity as dirty (for DEFERRED_EXPLICIT policy).
   * Under DEFERRED_IMPLICIT, entities are always dirty-checked automatically.
   */
  markDirty(instance: any): this {
    this.enterAttempt();
    const entry = this.trackedEntries.get(instance);
    if (!entry) throw notTracked("markDirty", instance);
    entry.explicitDirty = true;
    return this;
  }

  // ── Read-only Entities ─────────────────────────────────────────

  /**
   * Mark a tracked entity as read-only (immutable).
   * Read-only entities are skipped during dirty checking on flush.
   */
  markReadOnly(instance: any): this {
    this.enterAttempt();
    const entry = this.trackedEntries.get(instance);
    if (!entry) throw notTracked("markReadOnly", instance);
    entry.readOnly = true;
    return this;
  }

  /**
   * Check if a tracked entity is marked as read-only.
   */
  isReadOnly(instance: any): boolean {
    return this.trackedEntries.get(instance)?.readOnly === true;
  }

  // ── Bulk DML ───────────────────────────────────────────────────

  /**
   * Queue a bulk UPDATE operation.
   * Executes `UPDATE table SET ... WHERE ...` during flush.
   */
  updateMany<T>(
    entity: ClazzType<T>,
    options: { where: Record<string, any>; set: Record<string, any> },
  ): this {
    this.enterAttempt();
    this.idMap.validateEntity(entity);
    this.bulkUpdateQueue.push({
      entity, where: options.where, set: options.set, context: MetadataContext.capture(),
    });
    return this;
  }

  /**
   * Queue a bulk DELETE operation.
   * Executes `DELETE FROM table WHERE ...` during flush.
   */
  deleteMany<T>(entity: ClazzType<T>, where: Record<string, any>): this {
    this.enterAttempt();
    this.idMap.validateEntity(entity);
    this.bulkDeleteQueue.push({ entity, where, context: MetadataContext.capture() });
    return this;
  }

  // ── Flush Events ───────────────────────────────────────────────

  /**
   * Register a per-entity flush event listener.
   */
  onFlushEvent(type: FlushEventType, listener: FlushEventListener): this {
    this.enterAttempt();
    let listeners = this.flushListeners.get(type);
    if (!listeners) {
      listeners = [];
      this.flushListeners.set(type, listeners);
    }
    listeners.push(listener);
    return this;
  }

  // ── Nested UoW (Savepoint) ─────────────────────────────────────

  /**
   * Create a nested WriteBuffer for savepoint-scoped work.
   */
  beginNested(): WriteBuffer {
    return new WriteBuffer(this.ctx, this.options, this);
  }

  // ── Persistent Collections ─────────────────────────────────────

  /**
   * Wrap an entity's collection property with a PersistentCollection proxy.
   */
  wrapCollection<T>(instance: any, propertyKey: string): T[] {
    this.enterAttempt();
    const entry = this.trackedEntries.get(instance);
    if (!entry) throw notTracked("wrapCollection", instance);
    const arr = instance[propertyKey];
    if (!Array.isArray(arr)) {
      throw new InvalidQueryError(
        `Cannot wrapCollection: "${propertyKey}" is not an array.`,
        `Pass the name of a property that holds an array (a to-many relation).`,
      );
    }
    const wrapped = createPersistentCollection(arr, () => {
      if (entry) entry.explicitDirty = true;
    });
    instance[propertyKey] = wrapped;
    return wrapped;
  }

  // ── CRUD queuing ───────────────────────────────────────────────

  /**
   * Queue an INSERT operation.
   */
  save(entityClass: ClazzType<any>, data: Record<string, any>): this {
    this.enterAttempt();
    this.idMap.validateEntity(entityClass);
    this.insertQueue.push({
      entity: rowClassOf(entityClass, data), data, context: this.idMap.queuedContext(),
    });
    return this;
  }

  /**
   * Queue a DELETE operation.
   */
  delete(entityClass: ClazzType<any>, criteria: Record<string, any>): this {
    this.enterAttempt();
    this.idMap.validateEntity(entityClass);
    this.deleteQueue.push({ entity: entityClass, criteria, context: MetadataContext.capture() });
    return this;
  }

  /**
   * Register an entity instance for insertion.
   */
  persist(instance: any): this {
    this.enterAttempt();
    const entityClass = instance.constructor as ClazzType<any>;
    this.idMap.validateEntity(entityClass);
    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);

    const hasPk = pkColumns.every(pk => {
      const v = instance[pk];
      return v !== undefined && v !== null;
    });

    if (hasPk) {
      // persist() of a removed instance whose DELETE has not run cancels it.
      if (
        this.idMap.stateMap.get(instance) === EntityState.REMOVED &&
        this.cancelQueuedDelete(entityClass, instance, pkColumns, this.removedEntries.get(instance)?.context)
      ) {
        const removed = this.removedEntries.get(instance);
        if (removed) return this.trackRemovedAgain(instance, removed);
      }
      // An auto-increment PK is only present once the row exists, so a present
      // value means the entity was loaded → track it as managed. A key the
      // application chooses (@PrimaryColumn, or a uuid the caller set) is set
      // on a brand-new entity too, so its presence tells us nothing about
      // whether the row exists: only treat it as managed if the buffer already
      // knows the instance (tracked, or MANAGED from a prior flush). Otherwise
      // it is queued, and the flush asks the table whether to INSERT or UPDATE.
      const alreadyKnown =
        this.trackedEntries.has(instance) ||
        this.idMap.stateMap.get(instance) === EntityState.MANAGED;
      if (this.idMap.hasDatabaseGeneratedPk(entityClass) || alreadyKnown) {
        this.cancelQueuedDelete(entityClass, instance, pkColumns);
        return this.track(instance);
      }
    }

    // Idempotent — same reference
    if (this.persistQueue.some(e => e.instance === instance)) return this;

    // Its key was cleared: it is a new row, and no longer the one it was loaded from.
    if (this.trackedEntries.has(instance)) this.untrack(instance);

    this.persistQueue.push({
      entity: entityClass, instance, columnNames, pkColumns, context: this.idMap.queuedContext(),
    });
    this.idMap.stateMap.set(instance, EntityState.NEW);
    if (this.options.logging) this.log("persist (queued INSERT)", { entity: entityClass.name });
    return this;
  }

  /**
   * Mark an entity instance for deletion.
   */
  remove(instance: any): this {
    this.enterAttempt();
    const entityClass = instance.constructor as ClazzType<any>;
    this.idMap.validateEntity(entityClass);
    const { pkColumns } = this.idMap.getColumnInfo(entityClass);

    // If in persistQueue → cancel INSERT, no DELETE needed.
    // Checked before PK validation so a NEW entity whose PK has not been
    // generated yet can still be removed (the pending INSERT is cancelled).
    const idx = this.persistQueue.findIndex(e => e.instance === instance);
    if (idx !== -1) {
      this.persistQueue.splice(idx, 1);
      if (this.trackedEntries.has(instance)) this.untrack(instance);
      this.idMap.stateMap.delete(instance);
      return this;
    }

    // Build criteria from PK
    const criteria: Record<string, any> = {};
    for (const pk of pkColumns) {
      const v = instance[pk];
      if (v === undefined || v === null) {
        throw new OrmError(
          OrmErrorCode.PRIMARY_KEY_NOT_FOUND,
          `Cannot remove "${entityClass.name}": PK "${pk}" is ${v}.`,
          `Set the primary key on the instance, or remove an instance the buffer loaded.`,
        );
      }
      criteria[pk] = v;
    }

    // Untrack if tracked
    const entry = this.trackedEntries.get(instance);
    if (entry) {
      this.idMap.assertKeepsKey(entry, instance);
      this.removedEntries.set(instance, entry);
      this.untrack(instance);
    }

    this.deleteQueue.push({
      entity: entityClass, criteria, ownRow: true, context: entry ? entry.context : this.idMap.queuedContext(),
    });
    this.idMap.stateMap.set(instance, EntityState.REMOVED);
    if (this.options.logging) this.log("remove (queued DELETE)", { entity: entityClass.name, criteria });
    return this;
  }

  /**
   * Cancel pending DELETEs queued for the same entity + PK.
   * persist() after remove() re-manages the entity instead of deleting it
   * (Hibernate semantics: persisting a removed entity cancels the removal).
   * Only exact PK-shaped criteria are cancelled — criteria deletes queued
   * via delete() with non-PK shapes are left untouched. So is the DELETE of
   * the row that has this key in the schema of another tenant than `context`.
   */
  private cancelQueuedDelete(
    entityClass: ClazzType<any>,
    instance: any,
    pkColumns: string[],
    context: TenantContext = null,
  ): boolean {
    const schemaIn = (entry: InTenant): string | undefined =>
      inTenantOf(entry, () => this.idMap.tenantSchemaOf(entityClass));
    let cancelled = false;
    for (let i = this.deleteQueue.length - 1; i >= 0; i--) {
      const e = this.deleteQueue[i];
      if (
        e.entity === entityClass &&
        Object.keys(e.criteria).length === pkColumns.length &&
        pkColumns.every(pk => e.criteria[pk] === instance[pk]) &&
        schemaIn(e) === schemaIn({ context })
      ) {
        this.deleteQueue.splice(i, 1);
        cancelled = true;
      }
    }
    return cancelled;
  }

  /**
   * Tracks a removed instance again with the entry remove() took it off
   * with. A fresh track() would take the instance's current values as the
   * baseline and drop every edit not yet flushed.
   */
  private trackRemovedAgain(instance: any, removed: TrackedEntry): this {
    this.removedEntries.delete(instance);
    inTenantOf(removed, () => this.track(instance));
    const entry = this.trackedEntries.get(instance);
    if (entry) {
      entry.snapshot = removed.snapshot;
      entry.collectionSnapshots = removed.collectionSnapshots;
      entry.explicitDirty = removed.explicitDirty;
      entry.readOnly = removed.readOnly;
    }
    return this;
  }

  /**
   * Detach an entity from the buffer entirely.
   * When cascade is enabled, propagates detach to related entities.
   */
  detach(instance: any, visited?: Set<any>): this {
    this.enterAttempt();
    const seen = visited ?? new Set<any>();
    if (seen.has(instance)) return this;
    seen.add(instance);

    // Remove from persist queue if present
    const idx = this.persistQueue.findIndex(e => e.instance === instance);
    if (idx !== -1) this.persistQueue.splice(idx, 1);

    // Remove from tracking + identity map
    const entry = this.trackedEntries.get(instance);
    if (entry) {
      this.idMap.forgetKey(entry);
      this.trackedEntries.delete(instance);
    }

    this.idMap.stateMap.delete(instance);
    this.idMap.forgetReleased(instance);

    // Cascade detach
    if (this.options.cascade.detach) {
      const entityClass = instance.constructor as ClazzType<any>;
      this.cascade.propagateToRelations(instance, entityClass, (child) => {
        this.detach(child, seen);
      });
    }

    return this;
  }

  /**
   * Detach a tracked entity by class + primary key, without needing the
   * instance reference. Useful when only a PK is available (e.g. from an
   * external API request).
   *
   * Looks up the instance in the Identity Map and delegates to `detach()`.
   * If no matching instance is tracked, this is a no-op (idempotent).
   *
   * Cascade behavior follows the same rules as `detach(instance)`.
   *
   * @param entityClass — the entity class
   * @param pk — scalar PK value, or an object for composite PKs
   */
  detachByPk<T>(entityClass: ClazzType<T>, pk: any): this {
    this.idMap.validateEntity(entityClass);
    const { pkColumns } = this.idMap.getColumnInfo(entityClass);

    // Build a probe instance to compute the identity key.
    // Mirrors the PK normalization in getReference().
    const probe = this.idMap.keyProbe(entityClass, pk);

    let key: string;
    try {
      key = this.idMap.buildIdentityKey(entityClass as ClazzType<any>, probe, pkColumns);
    } catch {
      // PK columns missing → nothing to detach
      return this;
    }

    const existing = this.idMap.identityMap.get(key);
    if (existing) {
      return this.detach(existing);
    }

    if (this.options.logging) this.log("detachByPk → no-op (not tracked)", { entity: entityClass.name, key });
    return this;
  }

  /**
   * Detach every tracked entity and pending persist-queue instance,
   * transitioning each to `EntityState.DETACHED` and clearing the
   * Identity Map.
   *
   * Pending persist-queue entries are removed (their queued INSERTs
   * are cancelled). Other queues — `delete`, `bulkUpdate`, `bulkDelete`
   * and legacy `save`/`delete` queues — are left intact, since they
   * operate on classes/criteria rather than tracked instances. Use
   * `clear()` for a full reset.
   */
  detachAll(): this {
    this.enterAttempt();
    const detachedInstances: any[] = [];

    // Snapshot persist-queue instances, then clear the queue
    for (const entry of this.persistQueue) {
      detachedInstances.push(entry.instance);
    }
    this.persistQueue.length = 0;

    // Snapshot tracked instances, then clear tracking + identity map
    for (const instance of this.trackedEntries.keys()) {
      detachedInstances.push(instance);
    }
    this.trackedEntries.clear();
    this.idMap.identityMap.clear();
    this.idMap.forgetReleased();

    // Transition each to DETACHED
    for (const instance of detachedInstances) {
      this.idMap.stateMap.delete(instance);
    }

    if (this.options.logging) {
      this.log("detachAll", { count: detachedInstances.length });
    }

    return this;
  }

  /**
   * Merge a detached instance into the buffer.
   * When cascade is enabled, propagates merge to related entities.
   */
  merge(instance: any, visited?: Set<any>): this {
    this.enterAttempt();
    const seen = visited ?? new Set<any>();
    if (seen.has(instance)) return this;
    seen.add(instance);

    const entityClass = instance.constructor as ClazzType<any>;
    this.idMap.validateEntity(entityClass);
    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);

    let mergedIntoExisting = false;
    try {
      const key = this.idMap.buildIdentityKey(entityClass, instance, pkColumns);
      const existing = this.idMap.identityMap.get(key);
      if (existing && existing !== instance) {
        for (const col of columnNames) {
          if (instance[col] !== undefined) existing[col] = instance[col];
        }
        this.mergeForeignKeys(entityClass, instance, existing);
        mergedIntoExisting = true;
      }
    } catch (err) {
      // PK missing → track as new; only swallow identity key errors
      if (
        !(
          err instanceof OrmError &&
          err.code === OrmErrorCode.PRIMARY_KEY_NOT_FOUND
        )
      ) {
        throw err;
      }
    }

    if (!mergedIntoExisting) {
      // Not in the identity map. A full PK means this is a DETACHED entity
      // representing an existing row, so its columns must be written back on
      // flush — plain track() snapshots the current values and yields a zero
      // diff, silently dropping the detached edits. Track it with a
      // forced-dirty baseline so exactly the columns it carries are UPDATEd.
      const hasFullPk =
        pkColumns.length > 0 &&
        pkColumns.every((pk) => instance[pk] !== undefined && instance[pk] !== null);
      if (hasFullPk && !this.trackedEntries.has(instance)) {
        this.trackAsMergedDetached(instance, entityClass, columnNames, pkColumns);
      } else {
        this.track(instance);
      }
    }

    // Cascade merge
    if (this.options.cascade.merge) {
      this.cascade.propagateToRelations(instance, entityClass, (child) => {
        try { this.merge(child, seen); } catch (err) {
          // Only swallow "not registered" errors
          if (
            err instanceof OrmError &&
            err.code === OrmErrorCode.ENTITY_METADATA_NOT_FOUND
          ) {
            return;
          }
          throw err;
        }
      });
    }

    return this;
  }

  /**
   * Points the relations of `existing` that hold a foreign key at the rows a
   * detached `instance` names, by the relation or by its key alone. A
   * relation the detached instance says nothing about stays as it is.
   */
  private mergeForeignKeys(entityClass: ClazzType<any>, instance: any, existing: any): void {
    const byKey = new Set<string>();
    for (const field of this.idMap.foreignKeyFields(entityClass)) {
      const own = Object.getOwnPropertyDescriptor(instance, field.relation);
      const held = own && "value" in own && !isNotFound(instance, field.relation) ? own.value : undefined;
      const related = readLoadedRelationValue(instance, field.relation);
      if (related !== undefined) {
        existing[field.relation] = this.mapThroughExisting(field.getTarget() as ClazzType<any>, related);
      } else if (held === null || (held !== undefined && typeof held !== "object")) {
        existing[field.relation] = held;
      } else if (instance[field.property] !== undefined) {
        byKey.add(field.relation);
      }
    }
    const stale = this.idMap.staleRelations(existing, entityClass);
    this.lazyInjector.unload(existing, entityClass, [...byKey].filter((relation) => stale.has(relation)));
  }

  /**
   * Track a detached instance for merge() so that every column it actually
   * defines is written back on flush.
   *
   * A normal track() snapshots the instance's current values, so the flush
   * dirty-check finds no difference and the detached edits are lost. Here the
   * snapshot is seeded with {@link MERGE_DIRTY_SENTINEL} for each defined
   * non-PK column, which never equals a real value — forcing those columns
   * dirty. Columns the caller left undefined keep an undefined baseline and are
   * not touched, so unset columns are never accidentally nulled out.
   */
  private trackAsMergedDetached(
    instance: any,
    entityClass: ClazzType<any>,
    columnNames: string[],
    pkColumns: string[],
  ): void {
    this.track(instance);
    const entry = this.trackedEntries.get(instance);
    if (!entry) return;
    const forced: Record<string, any> = {};
    for (const col of columnNames) {
      if (pkColumns.includes(col)) {
        forced[col] = instance[col];
      } else {
        forced[col] = instance[col] === undefined ? undefined : MERGE_DIRTY_SENTINEL;
      }
    }
    entry.snapshot = forced;
  }

  /**
   * Refresh a tracked entity from the database.
   * When cascade is enabled, propagates refresh to tracked related entities.
   */
  async refresh(instance: any, visited?: Set<any>): Promise<this> {
    this.enterAttempt();
    const seen = visited ?? new Set<any>();
    if (seen.has(instance)) return this;
    seen.add(instance);

    const entry = this.trackedEntries.get(instance);
    if (!entry) throw notTracked("refresh", instance);
    await inTenantOf(entry, () => this.refreshEntry(entry, seen));
    return this;
  }

  private async refreshEntry(entry: TrackedEntry, seen: Set<any>): Promise<void> {
    const { instance } = entry;
    this.idMap.assertKeepsKey(entry, instance);
    const where = this.idMap.buildPkWhere(instance, entry.pkColumns);
    const fresh = await this.idMap.ownRow(this.ctx.em, entry.entity, { where: where as any });
    if (!fresh) {
      throw new EntityNotFoundError(
        entry.entity.name,
        `refresh() found no row for ${renderCriteria(where)}.`,
      );
    }

    for (const col of [...entry.columnNames, ...this.idMap.computedProperties(instance)]) {
      instance[col] = (fresh as any)[col];
    }
    this.referenceStubs.delete(instance);
    // A relation that names another row than the key just read is loaded
    // anew: left in place, the next flush would write its key back.
    const stale = this.idMap.staleRelations(instance, entry.entity, fresh);
    this.lazyInjector.unload(instance, entry.entity, [...stale, ...this.resetCollections(entry)]);
    this.resolveLoadedRelations(entry.entity, fresh, instance, new Map([[fresh, instance]]));
    for (const relation of stale) await instance[relation];
    entry.snapshot = this.strategy.snapshot(instance, entry.columnNames);
    entry.collectionSnapshots = this.baselinesOf(instance, entry.entity);
    this.readAgainAfterRollback(instance);

    // Cascade refresh to tracked related entities
    if (this.options.cascade.refresh) {
      const entityClass = instance.constructor as ClazzType<any>;
      for (const child of this.cascade.getTrackedRelatedEntities(instance, entityClass, this.trackedEntries)) {
        await this.refresh(child, seen);
      }
    }
  }

  /**
   * Drops the unsaved changes of the collections and inverse `@OneToOne`
   * relations of `entry`: a loaded one holds the rows it was loaded with
   * again. Returns the ones that were never loaded, whose rows are not known.
   */
  private resetCollections({ instance, entity, collectionSnapshots = [] }: TrackedEntry): string[] {
    const known = new Set(collectionSnapshots.map((snapshot) => snapshot.propertyKey));
    const unloaded = snapshotCollections(instance, entity)
      .map((snapshot) => snapshot.propertyKey)
      .filter((propertyKey) => !known.has(propertyKey));

    for (const snapshot of collectionSnapshots) {
      const { propertyKey, relationType, originalItems } = snapshot;
      const own = Object.getOwnPropertyDescriptor(instance, propertyKey);
      if (own && !("value" in own)) continue; // not loaded
      if (relationType === "oneToOne") {
        const [row] = originalItems;
        if (readLoadedRelationValue(instance, propertyKey) === row) continue;
        if (row) instance[propertyKey] = row;
        else unloaded.push(propertyKey);
      } else if (diffCollection(instance, snapshot)) {
        // In place: the caller may hold the array, or have wrapped it.
        if (!Array.isArray(instance[propertyKey])) instance[propertyKey] = [];
        const rows: any[] = instance[propertyKey];
        rows.length = 0;
        for (const row of originalItems) rows.push(row);
      }
    }
    return unloaded;
  }

  /**
   * Returns all tracked entity instances.
   */
  tracked(): any[] {
    this.enterAttempt();
    return [...this.trackedEntries.values()].map((e) => e.instance);
  }

  /**
   * Returns tracked entities that have changed since their snapshot.
   */
  dirty(): any[] {
    this.enterAttempt();
    const result: any[] = [];
    for (const entry of this.trackedEntries.values()) {
      const diff = this.strategy.diff(
        this.idMap.foreignKeyView(entry.instance, entry.entity),
        entry.snapshot,
        entry.columnNames,
        entry.pkColumns,
      );
      if (diff) {
        result.push(entry.instance);
      }
    }
    return result;
  }

  /**
   * Remove a specific entity from tracking and the Identity Map.
   */
  untrack(instance: any): this {
    this.enterAttempt();
    const entry = this.trackedEntries.get(instance);
    if (entry) {
      this.idMap.forgetKey(entry);
      if (this.options.logging) this.log("untrack", { entity: entry.entity.name, key: entry.key });
    }
    this.trackedEntries.delete(instance);
    this.idMap.stateMap.delete(instance);
    this.idMap.forgetReleased(instance);
    return this;
  }

  /**
   * Clear all tracked entities, Identity Map, and queued operations.
   */
  clear(): this {
    this.enterAttempt();
    this.trackedEntries.clear();
    this.idMap.forgetReleased();
    this.removedEntries = new WeakMap();
    this.idMap.identityMap.clear();
    this.insertQueue.length = 0;
    this.deleteQueue.length = 0;
    this.persistQueue.length = 0;
    this.bulkUpdateQueue.length = 0;
    this.bulkDeleteQueue.length = 0;
    this.idMap.stateMap.clear();
    return this;
  }

  /**
   * Returns the total count of tracked + queued operations.
   */
  size(): {
    tracked: number; inserts: number; deletes: number; persists: number;
    bulkUpdates: number; bulkDeletes: number; identityMap: number;
  } {
    return {
      tracked: this.trackedEntries.size,
      inserts: this.insertQueue.length,
      deletes: this.deleteQueue.length,
      persists: this.persistQueue.length,
      bulkUpdates: this.bulkUpdateQueue.length,
      bulkDeletes: this.bulkDeleteQueue.length,
      identityMap: this.idMap.identityMap.size,
    };
  }

  /**
   * Preview the operations flush() will execute, in execution order:
   * updates → persists (with cascade-persist children) → legacy inserts →
   * collection diffs (O2M cascade writes, orphan removals, M2M pivot sync) →
   * deletes → bulk updates → bulk deletes.
   *
   * Mirrors flush()'s eligibility rules: read-only entries and — under
   * `ChangeTrackingPolicy.DEFERRED_EXPLICIT` — entries not marked dirty are
   * excluded from updates AND collection-diff processing, exactly as flush
   * excludes them. Orphan-removal entries spare reparented children with the
   * same identity/PK matching flush applies.
   *
   * Known gaps versus the actual flush (DB state is not consulted; see the
   * write-buffer guide):
   * - Cascade DELETE expansion (children of a queued delete discovered via
   *   DB queries) is not listed — only the queued delete itself appears.
   * - DB-generated PKs do not exist yet, so FK / pivot values derived from
   *   them are omitted from entry data (the operations are still listed).
   * - Cascade re-saves of children of dirty TRACKED parents are not listed.
   */
  preview(): BufferPreviewEntry[] {
    const queued = new Set<any>(this.persistQueue.map((entry) => entry.instance));
    const run: PreviewRun = {
      visited: this.idMap.removedInstances(), queued, entries: [], links: [],
      linked: new Set(), unlinked: new Set(), keyless: new Map(),
    };
    const { entries, visited } = run;
    const indexMap = buildTopologicalIndexMap(this.ctx.getEntities());

    // 1. Updates — same eligibility filter + topological order as flush
    const eligible = sortByIndex(
      [...this.trackedEntries.values()].filter(
        (e) => !e.readOnly && this.shouldDirtyCheck(e),
      ),
      indexMap,
    );
    for (const entry of eligible) {
      const { view, pending } = this.idMap.foreignKeyState(entry.instance, entry.entity);
      const diff = this.strategy.diff(view, entry.snapshot, entry.columnNames, entry.pkColumns);
      // The key of a target the flush inserts first is not known yet, but
      // the UPDATE that writes it is.
      const awaitsTarget = pending.some(
        ({ field, target }) =>
          !queued.has(target) && this.cascade.savesTargetOf(entry.entity, field.relation),
      );
      if (diff || awaitsTarget) {
        this.cascade.previewReferencedRows(entry.entity, entry.instance, run);
        entries.push({
          action: "update",
          entity: entry.entity.name,
          where: this.idMap.buildPkWhere(entry.instance, entry.pkColumns),
          data: diff ?? {},
        });
        visited.add(entry.instance);
      }
    }

    const { replaced, remaining } = this.partitionDeletes(this.deleteQueue, this.persistQueue, this.insertQueue);
    const previewDeletes = (deletes: QueuedDelete[]): void => {
      for (const del of sortByIndex(deletes, indexMap, true)) {
        entries.push({ action: "delete", entity: del.entity.name, criteria: del.criteria });
      }
    };
    previewDeletes(replaced);

    // 2. Persists (instance-based inserts) + their cascade-persist children
    const sortedPersists = sortByIndex([...this.persistQueue], indexMap);
    const queuedKeys = this.cascade.previewQueuedKeys([...eligible, ...sortedPersists], queued);
    for (const entry of sortedPersists) {
      this.cascade.previewReferencedRows(entry.entity, entry.instance, run);
      const data: Record<string, any> = {};
      const view = this.idMap.foreignKeyView(entry.instance, entry.entity);
      for (const col of entry.columnNames) {
        if (view[col] !== undefined) data[col] = view[col];
      }
      Object.assign(data, queuedKeys.get(entry.instance));
      entries.push({
        action: "insert",
        entity: entry.entity.name,
        data,
      });
      visited.add(entry.instance);
      this.cascade.collectCascadePreviewInserts(entry.entity, entry.instance, run);
    }

    // 3. Legacy inserts (plain object)
    for (const insert of this.insertQueue) {
      entries.push({
        action: "insert",
        entity: insert.entity.name,
        data: insert.data,
      });
    }

    // 4. Collection diffs — same two-pass reparent handling as flush
    const { reparented, pendingDiffs } = this.collectCollectionDiffs(eligible, this.persistQueue);
    for (const { entry, colSnap, diff } of pendingDiffs) {
      if (colSnap.relationType === "oneToMany") {
        const childInfo = this.idMap.getColumnInfo(colSnap.relatedEntity);
        if (this.options.cascade.persist && hasCascade(colSnap.cascade, "insert")) {
          const keyOf = colSnap.mappedBy
            ? this.cascade.previewChildKeys(
                entry.instance, entry.entity, colSnap.relatedEntity, colSnap.mappedBy,
              )
            : undefined;
          for (const child of diff.added) {
            if (visited.has(child)) continue;
            this.cascade.previewSave(colSnap.relatedEntity, child, keyOf?.(child) ?? {}, run);
          }
        }

        if (this.options.orphanRemoval) {
          for (const child of diff.removed) {
            if (reparented.instances.has(child)) continue;
            const criteria: Record<string, any> = {};
            for (const pk of childInfo.pkColumns) {
              const v = child[pk];
              if (v !== undefined && v !== null) criteria[pk] = v;
            }
            if (Object.keys(criteria).length === 0) continue;
            if (reparented.keys.has(inTenantOf(entry, () => this.idMap.rowKeyOf(colSnap.relatedEntity, child)))) continue;
            entries.push({
              action: "delete",
              entity: rowClassOf(colSnap.relatedEntity, child).name,
              criteria,
            });
          }
        }
      } else if (colSnap.relationType === "oneToOne") {
        const rel = this.cascade
          .savedCounterparts(entry.entity)
          .find((r) => r.property === colSnap.propertyKey);
        if (!rel) continue;
        for (const related of diff.added) {
          if (visited.has(related) || queued.has(related)) continue;
          const key = this.cascade.previewCounterpartKey(entry.instance, rel, related);
          this.cascade.previewSave(rel.relatedEntity, related, key, run);
        }
      } else if (colSnap.relationType === "manyToMany") {
        this.cascade.previewManyToManyDiff(entry, diff, run);
      }
    }
    entries.push(...run.links);

    // 5. Deletes (reverse topological order, matching flush)
    previewDeletes(remaining);

    // 6. Bulk updates
    for (const bu of this.bulkUpdateQueue) {
      entries.push({
        action: "bulkUpdate",
        entity: bu.entity.name,
        where: bu.where,
        set: bu.set,
      });
    }

    // 7. Bulk deletes
    for (const bd of this.bulkDeleteQueue) {
      entries.push({
        action: "bulkDelete",
        entity: bd.entity.name,
        where: bd.where,
      });
    }

    return entries;
  }

  /**
   * First pass of collection-diff processing, shared by flush() and
   * preview(): compute every collection diff for the given (already
   * eligibility-filtered) tracked entries, and collect the children ADDED to
   * any parent's O2M collection — by identity and by PK — so orphan removal
   * can spare reparented children (a child moved from parent A to B lands in
   * A.removed AND B.added).
   */
  private collectCollectionDiffs(
    trackedList: TrackedEntry[],
    persisted: readonly Queued<PersistEntry>[],
  ): {
    reparented: ReparentedChildren;
    pendingDiffs: Array<{ entry: TrackedEntry; colSnap: CollectionSnapshot; diff: CollectionDiff }>;
  } {
    const reparented: ReparentedChildren = { instances: new Set(), keys: new Set() };
    const pendingDiffs: Array<{ entry: TrackedEntry; colSnap: CollectionSnapshot; diff: CollectionDiff }> = [];
    const addReparented = (relatedEntity: ClazzType<any>, child: any): void => {
      reparented.instances.add(child);
      const key = this.idMap.rowKeyOf(relatedEntity, child);
      if (key !== undefined) reparented.keys.add(key);
    };
    for (const entry of trackedList) {
      for (const diff of this.collectionDiffsOf(entry)) {
        const colSnap = diff.snapshot;
        if (colSnap.relationType === "oneToMany") {
          // A child that belongs to another parent by now only leaves a
          // collection that was out of date. Nothing is removed by that.
          diff.removed = diff.removed.filter(
            (child) => this.idMap.placeOf(child, entry.instance, colSnap.propertyKey, colSnap.mappedBy) !== "elsewhere",
          );
          inTenantOf(entry, () => {
            for (const child of diff.added) addReparented(colSnap.relatedEntity, child);
          });
        }
        pendingDiffs.push({ entry, colSnap, diff });
      }
    }
    // A child a persisted parent holds moves to that parent when the persist
    // step cascades, so it is no orphan of the tracked parent it left.
    for (const entry of persisted) {
      for (const colSnap of snapshotCollections(entry.instance, entry.entity)) {
        if (colSnap.relationType !== "oneToMany") continue;
        inTenantOf(entry, () => {
          for (const child of colSnap.originalItems) addReparented(colSnap.relatedEntity, child);
        });
      }
    }
    return { reparented, pendingDiffs };
  }

  /** The changes to the collections of a tracked entity, one at a time. */
  private *collectionDiffsOf(entry: TrackedEntry): Generator<CollectionDiff> {
    for (const snapshot of entry.collectionSnapshots ?? []) {
      const diff = diffCollection(entry.instance, snapshot);
      if (diff) yield diff;
    }
    yield* assignedCollections(entry.instance, entry.entity, entry.collectionSnapshots);
  }

  /**
   * Typed changeset — structured version of preview() with entity class
   * references. It leaves out the rows that only a cascade writes.
   */
  computeChanges(): BufferChangeset {
    const changeset: BufferChangeset = { inserts: [], updates: [], deletes: [] };
    const entities = this.ctx.getEntities();
    const eligible = [...this.trackedEntries.values()].filter(
      (entry) => !entry.readOnly && this.shouldDirtyCheck(entry),
    );

    // Updates
    for (const entry of eligible) {
      const diff = this.strategy.diff(
        this.idMap.foreignKeyView(entry.instance, entry.entity),
        entry.snapshot,
        entry.columnNames,
        entry.pkColumns,
      );
      if (diff) {
        changeset.updates.push({
          entity: entry.entity,
          data: diff,
          where: this.idMap.buildPkWhere(entry.instance, entry.pkColumns),
          instance: entry.instance,
        });
      }
    }

    // Persists
    const sortedPersists = sortForInsert([...this.persistQueue], entities);
    const queued = new Set<any>(sortedPersists.map((entry) => entry.instance));
    const queuedKeys = this.cascade.previewQueuedKeys([...eligible, ...sortedPersists], queued);
    for (const entry of sortedPersists) {
      const data: Record<string, any> = {};
      const view = this.idMap.foreignKeyView(entry.instance, entry.entity);
      for (const col of entry.columnNames) {
        if (view[col] !== undefined) data[col] = view[col];
      }
      Object.assign(data, queuedKeys.get(entry.instance));
      changeset.inserts.push({ entity: entry.entity, data, instance: entry.instance });
    }

    // Legacy inserts
    for (const insert of this.insertQueue) {
      changeset.inserts.push({ entity: insert.entity, data: insert.data });
    }

    // Deletes
    const sortedDeletes = sortForDelete([...this.deleteQueue], entities);
    for (const del of sortedDeletes) {
      changeset.deletes.push({ entity: del.entity, criteria: del.criteria });
    }

    return changeset;
  }

  /**
   * Execute all pending operations atomically within a transaction.
   * Order: updates → inserts → collection diffs → deletes.
   *
   * Flushes of one buffer run one after another: a flush called while
   * another one runs waits for it, and then writes what is left. Work queued
   * and entities changed while a flush runs are written by the next one.
   * That includes the listeners, hooks and subscribers of the flush itself,
   * where `flush()` does nothing.
   */
  async flush(): Promise<BufferFlushResult> {
    this.enterAttempt();
    if (this.isInsideFlush()) {
      WriteBuffer.logger.warn(
        "flush() was called by a listener, hook or subscriber of a flush of the same buffer and did nothing. " +
        "The next flush writes what is pending.",
      );
      return { updates: 0, inserts: 0, deletes: 0 };
    }
    while (this.flushing) await this.flushing;

    for (const entry of this.trackedEntries.values()) {
      if (!entry.readOnly && this.shouldDirtyCheck(entry)) this.idMap.assertKeepsKey(entry);
    }

    // No-op if nothing to do. Fast-check queues first to skip expensive diff when possible.
    // A relation set to a row nothing writes is work too: the flush refuses it.
    if (!this.hasQueuedWork() && !this.hasPendingWork(true)) {
      if (this.options.logging) this.log("flush → no-op (no pending work)");
      return { updates: 0, inserts: 0, deletes: 0 };
    }

    // Pre-flush validation: check @Validation constraints before touching the DB
    if (this.options.validateBeforeFlush) {
      this.validateAll();
    }

    const scope: FlushScope = { buffer: this, running: true, outer: flushScopes.getStore() };
    let flushed: BufferFlushResult | null;
    try {
      flushed = await flushScopes.run(scope, () => this.flushPending());
    } finally {
      scope.running = false;
    }
    if (!flushed) return { updates: 0, inserts: 0, deletes: 0 };

    // Post-flush callback. The flush is over: an error of the callback
    // reaches the caller, and the buffer keeps describing what was written.
    if (this.options.onFlush) {
      await this.options.onFlush(flushed);
    }
    return flushed;
  }

  /** Whether the caller runs inside a flush of this buffer: in a listener, a hook or a subscriber. */
  private isInsideFlush(): boolean {
    for (let scope = flushScopes.getStore(); scope; scope = scope.outer) {
      if (scope.buffer === this && scope.running) return true;
    }
    return false;
  }

  /** Waits until no flush of this buffer runs, and starts one; the function returned ends it. */
  private async takeTurn(): Promise<() => void> {
    while (this.flushing) await this.flushing;
    let settle!: () => void;
    this.flushing = new Promise<void>((resolve) => { settle = resolve; });
    return () => {
      this.flushing = null;
      settle();
    };
  }

  /**
   * Writes the pending work in one transaction and brings the buffer up to
   * date with it, or puts everything back when that fails. Null when another
   * flush wrote all of it first.
   */
  private async flushPending(): Promise<BufferFlushResult | null> {
    const em = this.ctx.em;

    // Both nested and top-level flush run inside em.transaction(). With an
    // ambient transaction (the caller wrapped the workflow in
    // em.transaction()), REQUIRED propagation joins it — so a nested
    // buffer's SAVEPOINT really is a savepoint inside the caller's
    // transaction, and a later rollback of that transaction undoes this
    // flush too. WITHOUT an ambient transaction, this flush opens and
    // commits its own transaction: the SAVEPOINT spans nothing beyond it,
    // and no parent rollback can ever reclaim the committed work.
    const joined = ambientSessionFor(em.getConnectionName(), em) !== undefined;
    if (this.parent && !joined) {
      WriteBuffer.logger.warn(
        "Nested buffer flush() called outside an enclosing transaction: " +
        "this flush commits immediately and independently, so its SAVEPOINT " +
        "gives no partial-rollback protection and a later parent rollback " +
        "will NOT undo this work. Wrap the whole workflow in " +
        "em.transaction(async () => { ... }) for real savepoint semantics.",
      );
    }

    let endTurn: (() => void) | undefined;
    let run: FlushRun | undefined;
    try {
      await em.transaction(async (txEm) => {
        // Taken inside the transaction: a flush that waited for its
        // connection while holding the turn would block the one that has it.
        endTurn ??= await this.takeTurn();
        if (!this.hasQueuedWork() && !this.hasPendingWork(true)) return;
        run = this.startRun();
        await this.inSavepoint(joined, () => this.writePending(txEm, run!));
      });
      if (!run) return null;
      this.settleRun(run);
      if (this.options.logging) this.log("flush → success", run.result);
      return run.result;
    } catch (error) {
      if (this.options.logging) this.log("flush → FAILED (queues restored)", { error: (error as Error).message });
      if (run) this.undoFailedRun(run);
      throw error;
    } finally {
      endTurn?.();
    }
  }

  /**
   * Runs `write` so that a failure takes back all of it and nothing else.
   *
   * A transaction the flush opened itself does that by rolling back. One that
   * the caller opened goes on when the caller catches the error, and would
   * keep the rows written before the failure, so the flush takes a SAVEPOINT
   * in it. A nested buffer always takes one.
   */
  private async inSavepoint(joined: boolean, write: () => Promise<void>): Promise<void> {
    const { em } = this.ctx;
    const session = ambientSessionFor(em.getConnectionName(), em);
    if (!session || !(joined || this.parent)) return write();
    const spName = `sp_${this.parent ? "nested" : "flush"}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await session.savepoint(spName);
    try {
      await write();
    } catch (error) {
      await rollbackToSavepoint(session, spName, error);
      throw error;
    }
  }

  /** Notes what the flush writes and the state it finds, before it changes anything. */
  private startRun(): FlushRun {
    if (this.options.logging) {
      const sz = this.size();
      this.log("flush → begin", {
        tracked: sz.tracked, persists: sz.persists, deletes: sz.deletes,
        inserts: sz.inserts, bulkUpdates: sz.bulkUpdates, bulkDeletes: sz.bulkDeletes,
      });
    }
    const persists = [...this.persistQueue];
    const run: FlushRun = {
      result: { updates: 0, inserts: 0, deletes: 0 },
      inserts: [...this.insertQueue],
      deletes: [...this.deleteQueue],
      persists,
      bulkUpdates: [...this.bulkUpdateQueue],
      bulkDeletes: [...this.bulkDeleteQueue],
      // Snapshot the pre-flush column values of every instance flush may mutate,
      // so a mid-flush failure (the whole transaction rolls back) can restore
      // them. Otherwise a persisted instance keeps a PK / an incremented @Version
      // / a timestamp for a row that no longer exists — ghost state that also
      // triggers a spurious OptimisticLockError on retry.
      columns: this.capturePreFlushColumnState(persists),
      // A cascade write or a bulk-update sync re-baselines a tracked entry in
      // the middle of the flush, and a DELETE takes the entries it matched out
      // of tracking. The rollback undoes the rows, so both have to go back
      // too, or the retry finds the entry clean and drops the change.
      tracking: this.capturePreFlushTracking(),
      removed: this.idMap.removedInstances(),
    };
    this.cascade.beginFlush(persists.map((entry) => entry.instance));
    this.idMap.resetPointedRelations();
    this.idMap.resetWritten();
    return run;
  }

  /** Writes the work of `run`, in the order {@link flush} states. */
  private async writePending(txEm: EntityManager, run: FlushRun): Promise<void> {
    const { result, inserts, deletes, persists, bulkUpdates, bulkDeletes, removed } = run;
    // Compute topological index map once for the entire flush
    const indexMap = buildTopologicalIndexMap(this.ctx.getEntities());
    const trackedAtStart = new Set<any>(run.tracking.map(({ instance }) => instance));
    const visited = new Set<any>(removed);

    // 1. Updates — dirty tracked entities (topological order)
    const sortedTracked = sortByIndex(
      [...this.trackedEntries.values()].filter(
        (e) => !e.readOnly && this.shouldDirtyCheck(e),
      ),
      indexMap,
    );
    // Marked again from here on, an entity has something for the next flush.
    for (const entry of sortedTracked) entry.explicitDirty = false;

    this.cascade.linkQueuedChildren([...sortedTracked, ...persists]);

    // The buffer writes columns: each tracked row's relations are written
    // onto its FK properties first, so the diff sees a relation that now
    // points elsewhere (or nowhere).
    this.flushExec.resetPendingForeignKeys();
    for (const entry of sortedTracked) {
      inTenantOf(entry, () => this.flushExec.syncForeignKeys(entry.entity, entry.instance));
    }

    // A dirty still-unhydrated getReference() stub is about to UPDATE a
    // row this buffer has never seen. Verify the row exists and hydrate
    // the stub against it (re-baselining, so only the user's writes stay
    // dirty) before any DML runs — otherwise a nonexistent PK degrades
    // into a 0-row UPDATE that reports success and silently drops the
    // write. Clean stubs are skipped: no diff, no UPDATE, no check.
    for (const entry of sortedTracked) {
      if (!this.referenceStubs.has(entry.instance)) continue;
      const stubDiff = this.strategy.diff(
        entry.instance,
        entry.snapshot,
        entry.columnNames,
        entry.pkColumns,
      );
      if (!stubDiff) continue;
      const where = this.idMap.buildPkWhere(entry.instance, entry.pkColumns);
      await inTenantOf(entry, async () => {
        const loaded = await this.idMap.ownRow(txEm, entry.entity, { where: where as any });
        if (!loaded) {
          throw new EntityNotFoundError(
            entry.entity.name,
            `The buffer holds a change to ${renderCriteria(where)}, a row that does not exist; the flush was rolled back.`,
          );
        }
        this.hydrateReference(entry.entity, entry.instance, loaded);
      });
    }

    await this.eachTenant(sortedTracked, indexMap, async (entries) => {
      if (this.options.batchUpdate) {
        await this.flushExec.flushUpdatesBatched(txEm, entries, visited, result);
        return;
      }
      for (const entry of entries) {
        // A dirty parent's cascade may already have written this instance
        // (with a snapshot re-baseline); writing it again would double
        // the UPDATE and the flush-event pairs.
        if (visited.has(entry.instance)) continue;
        const diff = await this.flushExec.diffAfterReferencedRows(txEm, entry, visited, result);
        if (diff) {
          if (this.options.logging) {
            const pk = this.idMap.buildPkWhere(entry.instance, entry.pkColumns);
            this.log("flush: UPDATE (dirty)", { entity: entry.entity.name, pk, changed: Object.keys(diff) });
          }
          await this.flushExec.emitFlushEvent("preUpdate", entry.entity, entry.instance, diff);
          const updated = await txEm.save(
            entry.entity,
            this.idMap.extractChangedData(entry.entity, entry.instance, entry.columnNames, entry.snapshot),
          );
          this.idMap.copySaved(entry.instance, updated, entry.columnNames);
          // @Version: ensure version is incremented on the instance
          // (MySQL without RETURNING may not return the new value)
          this.flushExec.ensureVersionIncrement(entry.entity, entry.instance, entry.snapshot);
          // @UpdateTimestamp: ensure timestamp is set on the instance
          this.flushExec.ensureTimestamps(entry.entity, entry.instance, false, updated);
          // The row holds these values now: a relation that reaches it
          // again in this flush must not write them a second time.
          this.idMap.rebaselineSnapshot(entry);
          result.updates++;
          visited.add(entry.instance);
          await this.flushExec.emitFlushEvent("postUpdate", entry.entity, entry.instance, diff);
          await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result);
        }
      }
    });

    // Whether the flush named the children of the rows it deleted, by class.
    const deleted: Array<[ClazzType<any>, boolean]> = [];
    // delete() cascades to rows the flush did not name.
    const evictGoneRows = (): Promise<void> =>
      this.flushExec.evictGoneRows(
        txEm, this.cascade.classesDeletedByCascade(deleted.splice(0)), this.trackedEntries,
      );

    // The row of a removed instance makes room for a new one with its key.
    const { replaced, remaining } = this.partitionDeletes(deletes, persists, inserts);
    if (replaced.length > 0) {
      await this.writeDeletes(txEm, replaced, deleted, result, indexMap);
      await evictGoneRows();
    }

    // 2. Persist queue (instance-based inserts — topological order)
    const sortedPersists = sortByIndex([...persists], indexMap);
    // A persisted instance whose key the caller chose may name a row that
    // is already there; save() updates that row, so it is flushed — and
    // counted and announced — as an update.
    const existing = new Set<any>();
    await this.eachTenant(sortedPersists, indexMap, async (entries) => {
      for (const instance of await this.flushExec.existingPersists(txEm, entries)) existing.add(instance);
    });

    if (this.options.batchInsert) {
      const newRows = sortedPersists.filter((entry) => !existing.has(entry.instance));
      await this.eachTenant(newRows, indexMap, (entries) =>
        this.flushExec.flushPersistsBatched(txEm, entries, visited, result));
      // After the inserts: an existing row may now point at a new one.
      const existingRows = sortedPersists.filter((entry) => existing.has(entry.instance));
      await this.eachTenant(existingRows, indexMap, async (entries) => {
        for (const entry of entries) await this.flushExec.flushPersistedUpdate(txEm, entry, visited, result);
      });
    } else {
      await this.eachTenant(sortedPersists, indexMap, async (entries) => {
        for (const entry of entries) {
          if (existing.has(entry.instance)) {
            await this.flushExec.flushPersistedUpdate(txEm, entry, visited, result);
            continue;
          }
          if (this.options.logging) this.log("flush: INSERT", { entity: entry.entity.name });
          await this.flushExec.emitFlushEvent("preInsert", entry.entity, entry.instance);
          await this.cascade.saveReferencedRows(txEm, entry.entity, entry.instance, visited, result);
          this.flushExec.syncForeignKeys(entry.entity, entry.instance);
          const saveData = this.idMap.extractColumnData(entry.instance, entry.columnNames);
          const saved = await txEm.save(entry.entity, saveData);
          this.idMap.copySaved(entry.instance, saved, entry.columnNames);
          // @CreateTimestamp / @UpdateTimestamp: ensure timestamps on the instance
          this.flushExec.ensureTimestamps(entry.entity, entry.instance, true, saved);
          this.idMap.noteWritten(entry.instance);
          result.inserts++;
          visited.add(entry.instance);
          await this.flushExec.emitFlushEvent("postInsert", entry.entity, entry.instance);
          await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result, "all");
        }
      });
    }

    // 3. Legacy inserts (plain object)
    for (const insert of inserts) {
      await inTenantOf(insert, () => txEm.save(insert.entity, insert.data));
      result.inserts++;
    }

    // 4. Collection diffs (O2M orphan removal + M2M pivot sync)
    // First pass (shared with preview()): compute every diff and collect
    // the children ADDED to any parent's O2M collection, so orphan
    // removal below spares reparented children.
    const { reparented, pendingDiffs } = this.collectCollectionDiffs(sortedTracked, persists);
    // What the diffs found is written below. A row that a listener puts into
    // a collection after this is a change for the next flush.
    const acceptBaselines = sortedTracked.map((entry) => this.nextBaselines(entry));
    // Orphan removal stops tracking the rows it deletes: what their own
    // collections hold is not written then.
    const isGone = (instance: any): boolean =>
      removed.has(instance) ||
      (trackedAtStart.has(instance) && !this.trackedEntries.has(instance));
    for (const { entry, colSnap, diff } of pendingDiffs) {
      if (isGone(entry.instance)) continue;
      await inTenantOf(entry, async () => {
        if (colSnap.relationType === "oneToMany") {
          await this.cascade.processOneToManyCollectionDiff(
            txEm, entry, diff, visited, result, reparented,
            (entity, criteria) => {
              deleted.push([entity, false]);
              this.flushExec.evictTrackedMatching(entity, criteria, this.trackedEntries, true);
            },
          );
        } else if (colSnap.relationType === "oneToOne") {
          await this.cascade.processCounterpartDiff(txEm, entry, diff, visited, result);
        } else if (colSnap.relationType === "manyToMany") {
          await this.cascade.processManyToManyCollectionDiff(txEm, entry, diff, visited, result);
        }
      });
    }
    for (const accept of acceptBaselines) accept();

    await evictGoneRows();
    await this.cascade.writePendingLinks(txEm, result, isGone);

    // Foreign keys whose target is a row this flush inserted after the
    // row holding them: every insert has run, so each target has its key.
    await this.flushExec.writePendingForeignKeys(txEm);

    // From here on the new rows are tracked, so a DELETE or a bulk operation
    // of this flush that matches one updates or evicts its instance too.
    this.trackWrittenRows(persists);

    // 5. and 6. Deletes, with the children they cascade to
    await this.writeDeletes(txEm, remaining, deleted, result, indexMap);

    // 7. Bulk UPDATE — sync tracked entries after execution
    for (const bu of bulkUpdates) {
      await inTenantOf(bu, async () => {
        await this.flushExec.executeBulkUpdate(txEm, bu);
        result.updates++;
        const moved = await this.flushExec.syncTrackedAfterBulkUpdate(txEm, bu, this.trackedEntries);
        for (const { tracked, relations } of moved) {
          this.lazyInjector.unload(tracked.instance, tracked.entity, relations);
        }
      });
    }

    // 8. Bulk DELETE — evict matching tracked entries after execution
    for (const bd of bulkDeletes) {
      await inTenantOf(bd, async () => {
        await this.flushExec.executeBulkDelete(txEm, bd);
        result.deletes++;
        this.flushExec.evictTrackedAfterBulkDelete(bd, this.trackedEntries);
      });
      deleted.push([bd.entity, false]);
    }

    await evictGoneRows();
  }

  /**
   * Runs `write` on `sorted`, the rows of one tenant at a time, each in the
   * tenant context it was read or queued in.
   */
  private async eachTenant<T extends InTenant & { entity: ClazzType<any> }>(
    sorted: readonly T[],
    indexMap: Map<ClazzType<any>, number>,
    write: (entries: T[]) => Promise<void>,
  ): Promise<void> {
    for (const tenant of byTenant(sorted, indexMap)) {
      await inTenantOf(tenant, () => write(tenant.entries));
    }
  }

  /**
   * The queued deletes a flush runs before its INSERTs, and the others, which
   * run after them. `remove()` names a row by its key, so when a new row takes
   * that key the DELETE has to run first: after the INSERT it would delete
   * the new row. What references the removed row goes with it.
   */
  private partitionDeletes(
    deletes: readonly Queued<QueuedDelete>[],
    persists: readonly Queued<PersistEntry>[],
    inserts: readonly Queued<InsertEntry>[],
  ): { replaced: Queued<QueuedDelete>[]; remaining: Queued<QueuedDelete>[] } {
    const keyOf = (entry: InTenant & { entity: ClazzType<any> }, row: any): string | undefined =>
      inTenantOf(entry, () => this.idMap.rowKeyOf(entry.entity, row));
    const written = new Set<string | undefined>([
      ...persists.map((entry) => keyOf(entry, entry.instance)),
      ...inserts.map((entry) => keyOf(entry, entry.data)),
    ]);
    written.delete(undefined);
    const first = new Set(
      written.size === 0
        ? []
        : deletes.filter((del) => del.ownRow && written.has(keyOf(del, del.criteria))),
    );
    for (const target of new Set([...first].map((del) => del.entity))) {
      const referencing = classesReferencing(this.ctx.getEntities(), target);
      for (const del of deletes) {
        if (referencing.has(del.entity)) first.add(del);
      }
    }
    return {
      replaced: deletes.filter((del) => first.has(del)),
      remaining: deletes.filter((del) => !first.has(del)),
    };
  }

  /** Runs queued deletes, children first, and notes in `deleted` the classes they deleted from. */
  private async writeDeletes(
    txEm: EntityManager,
    deletes: readonly Queued<QueuedDelete>[],
    deleted: Array<[ClazzType<any>, boolean]>,
    result: BufferFlushResult,
    indexMap: Map<ClazzType<any>, number>,
  ): Promise<void> {
    // The children stay out of the queue: a failed flush puts that back, and
    // the parent's removal may then be cancelled.
    const cascadeDeletes: Queued<DeleteEntry>[] = [];
    if (this.options.cascade.remove) {
      for (const del of deletes) {
        const children: DeleteEntry[] = [];
        await inTenantOf(del, () =>
          this.cascade.collectCascadeDeletes(txEm, del.entity, del.criteria, children, new Set(), del.ownRow));
        for (const child of children) cascadeDeletes.push({ ...child, context: del.context });
      }
    }
    // Reverse topological order — children first
    const sortedDeletes: Queued<QueuedDelete>[] = sortByIndex([...deletes, ...cascadeDeletes], indexMap, true);
    await this.eachTenant(sortedDeletes, indexMap, async (entries) => {
      for (const del of entries) {
        if (this.options.logging) this.log("flush: DELETE", { entity: del.entity.name, criteria: del.criteria });
        await this.flushExec.emitFlushEvent("preDelete", del.entity, undefined, undefined, del.criteria);
        const run = () => txEm.delete(del.entity, del.criteria);
        await (del.ownRow ? onOwnTable(del.entity, run) : run());
        result.deletes++;
        deleted.push([del.entity, this.options.cascade.remove]);
        // Keep the first-level cache honest: a criteria delete (or cascade
        // delete) must not leave a matching tracked instance behind, or a
        // later PK findOne would return the just-deleted row from cache.
        this.flushExec.evictTrackedMatching(del.entity, del.criteria, this.trackedEntries, del.ownRow);
        await this.flushExec.emitFlushEvent("postDelete", del.entity, undefined, undefined, del.criteria);
      }
    });
  }

  /**
   * Tracks the rows `persists` and their cascades wrote, against the values
   * each was written with: what a listener changed on one afterwards is a
   * change for the next flush.
   */
  private trackWrittenRows(persists: readonly Queued<PersistEntry>[]): void {
    for (const persist of persists) {
      const { instance } = persist;
      const written = this.idMap.writtenValues(instance);
      const entry = this.trackedEntries.get(instance);
      if (!entry) inTenantOf(persist, () => this.startTracking(instance, written));
      else if (written) entry.snapshot = written;
    }
    // So are the children a cascade inserted. Left untracked, a later edit to
    // one was never written, and a findOne of its key built a second instance
    // for the row.
    for (const [child, context] of this.cascade.cascadeInserted()) {
      if (this.trackedEntries.has(child)) continue;
      inTenantOf({ context }, () => {
        const { pkColumns } = this.idMap.getColumnInfo(child.constructor);
        const key = this.idMap.buildIdentityKey(child.constructor, child, pkColumns);
        const held = this.idMap.identityMap.get(key);
        if (held && held !== child) return;
        this.startTracking(child, this.idMap.writtenValues(child));
      });
    }
  }

  /** Brings the buffer up to date with a flush whose transaction went through. */
  private settleRun(run: FlushRun): void {
    const { em } = this.ctx;
    // The flush may have JOINED an ambient transaction (REQUIRED
    // propagation) — its writes are then only as durable as that outer
    // transaction, or as a savepoint of it. If the caller rolls back later,
    // the DB undoes this flush, but the bookkeeping (PK write-backs, clean
    // snapshots, identity-map entries) would keep describing rows that no
    // longer exist — a later PK findOne would serve a phantom from the
    // first-level cache. So a rollback puts the state back that the flush
    // found: instances come back PK-less, ready to re-persist on retry, and
    // changed ones are dirty again. Queues are NOT restored: a caller that
    // runs its workflow again queues its own work again.
    const ambientSession = ambientSessionFor(em.getConnectionName(), em);
    if (ambientSession) {
      const inserted = this.insertedBy(run);
      if (!this.loadedSinceFlush.has(ambientSession)) this.loadedSinceFlush.set(ambientSession, []);
      ambientSession.onRollback(() => {
        this.rewindRun(run, inserted);
        this.settleLoadedSince(ambientSession, inserted);
        if (this.options.logging) this.log("flush → rolled back (in-memory state restored)");
      });
    }
    // What another transaction commits stays when this one runs again, and
    // putting the buffer back would write it a second time.
    for (const session of this.attempts) {
      if (session !== ambientSession) this.attempts.delete(session);
    }

    this.idMap.settlePointedRelations();

    // Success — take what was written off the queues
    dequeue(this.insertQueue, run.inserts);
    dequeue(this.deleteQueue, run.deletes);
    dequeue(this.persistQueue, run.persists);
    dequeue(this.bulkUpdateQueue, run.bulkUpdates);
    dequeue(this.bulkDeleteQueue, run.bulkDeletes);

    if (this.options.retainAfterFlush) {
      // Every row that was written has its baseline by now. A read-only
      // entity is not written, and its current values become its baseline.
      for (const entry of this.trackedEntries.values()) {
        if (!entry.readOnly || !this.shouldDirtyCheck(entry)) continue;
        this.idMap.rebaselineSnapshot(entry);
        entry.explicitDirty = false;
        entry.collectionSnapshots = this.baselinesOf(entry.instance, entry.entity);
      }
    } else {
      const persisted = run.persists.filter(({ instance }) => this.trackedEntries.has(instance));
      this.trackedEntries.clear();
      this.idMap.identityMap.clear();
      // Update states for persists
      for (const { instance } of persisted) {
        this.idMap.stateMap.set(instance, EntityState.MANAGED);
      }
    }
  }

  /** The instances whose rows `run` inserted. */
  private insertedBy(run: FlushRun): Set<any> {
    return new Set([
      ...run.persists.map((entry) => entry.instance),
      ...this.cascade.cascadeInserted().keys(),
    ]);
  }

  /** Puts everything back after a flush that failed, so the caller can retry it. */
  private undoFailedRun(run: FlushRun): void {
    this.untrackInserted(run, this.insertedBy(run));
    this.idMap.releaseWritten();
    // Undo the in-place mutations flush applied to instances before it failed
    // (PK write-back, @Version bump, timestamps). The DB rolled the whole
    // transaction back, so restoring the pre-flush column values leaves each
    // instance exactly as the user left it — ready for a clean retry.
    this.restorePreFlushColumnState(run.columns);
    this.restorePreFlushTracking(run.tracking);
    for (const { instance } of run.persists) {
      if (!this.trackedEntries.has(instance)) this.idMap.stateMap.set(instance, EntityState.NEW);
    }
    // The queues still hold the work, ahead of what was queued since, unless
    // the flush itself was told to drop some of it.
    requeue(this.insertQueue, run.inserts);
    requeue(this.deleteQueue, run.deletes);
    requeue(this.persistQueue, run.persists);
    requeue(this.bulkUpdateQueue, run.bulkUpdates);
    requeue(this.bulkDeleteQueue, run.bulkDeletes);
  }

  /**
   * Undoes a flush that went through, after the transaction or the savepoint
   * it ran in was rolled back. What was loaded since stays tracked, and is
   * read again before it is used ({@link readAgainAfterRollback}).
   */
  private rewindRun(run: FlushRun, inserted: ReadonlySet<any>): void {
    // remove() after the flush is work of its own, and its DELETE is still
    // queued. A row the flush inserted is gone, so nothing is left to delete.
    const removedSince = [...this.idMap.removedInstances()].filter(
      (instance) => !run.removed.has(instance) && !inserted.has(instance),
    );
    for (const instance of inserted) {
      const { pkColumns } = this.idMap.getColumnInfo(instance.constructor);
      if (this.idMap.stateMap.get(instance) === EntityState.REMOVED) {
        this.cancelQueuedDelete(
          instance.constructor, instance, pkColumns, this.removedEntries.get(instance)?.context,
        );
      }
    }
    this.untrackInserted(run, inserted);
    this.restorePreFlushColumnState(run.columns);
    this.restorePreFlushTracking(run.tracking);
    for (const instance of inserted) {
      if (!this.trackedEntries.has(instance)) this.idMap.stateMap.delete(instance);
    }
    // The rows are back: a relation that holds one is written again.
    for (const instance of run.removed) this.idMap.stateMap.delete(instance);
    for (const instance of removedSince) {
      const entry = this.trackedEntries.get(instance);
      if (entry) {
        this.removedEntries.set(instance, entry);
        this.untrack(instance);
      }
      this.idMap.stateMap.set(instance, EntityState.REMOVED);
    }
  }

  /** Stops tracking the instances of `inserted` that `run` began to track. */
  private untrackInserted(run: FlushRun, inserted: Iterable<any>): void {
    const before = new Set<any>(run.tracking.map(({ instance }) => instance));
    for (const instance of inserted) {
      if (!before.has(instance) && this.trackedEntries.has(instance)) {
        this.idMap.detachTracked(instance, this.trackedEntries);
        this.idMap.forgetReleased(instance);
      }
    }
  }

  // ── Private helpers ──────────────────────────────────────────

  /**
   * Called first by every method that reads or changes what the buffer
   * holds. In a transaction that `retryOnDeadlock` may run again, the first
   * call keeps the state of the buffer, and a retry starts from it: what the
   * failed attempt loaded, changed and queued would otherwise be there when
   * the callback does it all again, and be written twice.
   */
  private enterAttempt(): void {
    const { em } = this.ctx;
    const session = ambientSessionFor(em.getConnectionName(), em);
    if (!session || !mayRetry(session) || this.attempts.has(session)) return;
    for (const ended of this.attempts) {
      if (!ended.isTransactionActive) this.attempts.delete(ended);
    }
    this.attempts.add(session);
    const restore = this.captureState();
    beforeRetry(session, () => {
      if (!this.attempts.delete(session)) return;
      restore();
      if (this.options.logging) this.log("transaction runs again (in-memory state restored)");
    });
  }

  /** Keeps everything the buffer holds, and returns what puts it back. */
  private captureState(): () => void {
    const { identityMap, stateMap } = this.idMap;
    const keep = <K, V>(map: Map<K, V>): (() => void) => {
      const items = [...map];
      return () => {
        map.clear();
        for (const [key, value] of items) map.set(key, value);
      };
    };
    const maps = [keep(this.trackedEntries), keep(identityMap), keep(stateMap as Map<any, string>)];
    const queues = [
      this.insertQueue, this.deleteQueue, this.persistQueue, this.bulkUpdateQueue, this.bulkDeleteQueue,
      ...this.flushListeners.values(),
    ].map((queue: unknown[]) => ({ queue, items: [...queue] }));
    const listened = new Set(this.flushListeners.keys());

    const removed = [...this.idMap.removedInstances()].map(
      (instance) => [instance, this.removedEntries.get(instance)] as const,
    );
    const entries = [...this.trackedEntries.values(), ...removed.flatMap(([, entry]) => entry ?? [])].map(
      (entry) => ({
        entry,
        fields: {
          ...entry,
          readOnly: entry.readOnly,
          explicitDirty: entry.explicitDirty,
          collectionSnapshots: entry.collectionSnapshots && [...entry.collectionSnapshots],
        },
        stub: this.referenceStubs.has(entry.instance),
      }),
    );
    const instances = [
      ...this.reachableFrom([
        ...this.persistQueue.map(({ instance }) => instance),
        ...this.trackedEntries.keys(),
        ...removed.map(([instance]) => instance),
      ]),
    ].map(([instance, columnNames]) => ({ instance, state: new InstanceState(instance, columnNames) }));

    return () => {
      const loaded = instances.map(({ instance, state }) => ({ instance, relations: state.restore() }));
      for (const restore of maps) restore();
      for (const { entry, fields, stub } of entries) {
        Object.assign(entry, fields);
        if (stub) this.referenceStubs.add(entry.instance);
        else this.referenceStubs.delete(entry.instance);
      }
      for (const { queue, items } of queues) queue.splice(0, queue.length, ...items);
      for (const type of [...this.flushListeners.keys()]) {
        if (!listened.has(type)) this.flushListeners.delete(type);
      }
      this.removedEntries = new WeakMap(
        removed.flatMap(([instance, entry]) => (entry ? [[instance, entry] as const] : [])),
      );
      for (const { instance, relations } of loaded) this.lazyInjector.reload(instance, relations);
    };
  }

  /**
   * Snapshot the current column values of every instance a flush may mutate:
   * all persist-queue instances (PK write-back), all tracked instances
   * (write-back / @Version bump / timestamps on UPDATE), and every instance
   * reachable from those roots through LOADED relation values — cascade
   * inserts mutate children in place too (generated PK, FK columns,
   * timestamps). Unloaded lazy proxies are never triggered by the walk.
   *
   * Returns a map from instance → its pre-flush column values, used by
   * {@link restorePreFlushColumnState} to undo those mutations if the flush
   * transaction rolls back.
   */
  private capturePreFlushColumnState(
    persists: PersistEntry[],
  ): Map<any, PreFlushColumnState> {
    const state = new Map<any, PreFlushColumnState>();
    const roots = [...persists.map((entry) => entry.instance), ...this.trackedEntries.keys()];
    for (const [instance, columnNames] of this.reachableFrom(roots)) {
      const columns: Record<string, any> = {};
      for (const col of columnNames) columns[col] = instance[col];
      // A cascade writes the parent's key onto the child's relation and key
      // properties, replacing a lazy accessor with a plain value. Their
      // descriptors are kept, so a failed flush can put the accessor back;
      // reading a descriptor never fires a getter.
      const foreignKeys = new Map<string, PropertyDescriptor | undefined>();
      for (const name of this.foreignKeyPropertyNames(instance.constructor)) {
        foreignKeys.set(name, Object.getOwnPropertyDescriptor(instance, name));
      }
      state.set(instance, { columns, foreignKeys, restoreReleased: this.idMap.keepReleased(instance) });
    }
    return state;
  }

  /**
   * `roots` and every entity they hold in a loaded relation, each with the
   * names of its columns. Unloaded relations are not triggered.
   */
  private reachableFrom(roots: Iterable<any>): Map<any, string[]> {
    const found = new Map<any, string[]>();
    const visit = (instance: any): void => {
      if (instance === null || typeof instance !== "object" || found.has(instance)) return;
      const ctor = instance.constructor as ClazzType<any>;
      if (typeof ctor !== "function" || (ctor as unknown) === Object) return;
      const { columnNames } = this.idMap.getColumnInfo(ctor);
      if (columnNames.length === 0) return;
      found.set(instance, [...columnNames, ...this.idMap.computedProperties(instance)]);
      this.cascade.forEachLoadedRelated(instance, ctor, visit);
    };
    for (const root of roots) visit(root);
    return found;
  }

  /**
   * What the buffer tracks when a flush starts: every tracked entry with its
   * baseline and state. Snapshots are replaced, never changed
   * in place, while a flush runs, so keeping the references is enough.
   */
  private capturePreFlushTracking(): PreFlushTracked[] {
    return [...this.trackedEntries].map(([instance, entry]) => ({
      instance,
      entry,
      key: entry.key,
      state: this.idMap.stateMap.get(instance),
      snapshot: entry.snapshot,
      collectionSnapshots: entry.collectionSnapshots ? [...entry.collectionSnapshots] : undefined,
      explicitDirty: entry.explicitDirty,
      stub: this.referenceStubs.has(instance),
    }));
  }

  /**
   * Puts back what {@link capturePreFlushTracking} kept after a failed
   * flush: the baselines, and the entries a DELETE of that flush took out of
   * tracking, whose rows the rollback brought back. An instance tracked since
   * gives way when it stands for the row of one that is back.
   */
  private restorePreFlushTracking(kept: PreFlushTracked[]): void {
    const keptInstances = new Set(kept.map((k) => k.instance));
    const trackedDuringFlush = [...this.trackedEntries].filter(
      ([instance]) => !keptInstances.has(instance),
    );
    this.trackedEntries.clear();
    for (const k of kept) {
      if (k.entry.key !== k.key) this.idMap.forgetKey(k.entry);
      k.entry.key = k.key;
    }
    for (const k of kept) {
      k.entry.snapshot = k.snapshot;
      k.entry.collectionSnapshots = k.collectionSnapshots;
      k.entry.explicitDirty = k.explicitDirty;
      // Its columns are unset again, so a findOne() has to load the row.
      if (k.stub) this.referenceStubs.add(k.instance);
      this.trackedEntries.set(k.instance, k.entry);
      this.idMap.identityMap.set(k.entry.key, k.instance);
      if (k.state === undefined) this.idMap.stateMap.delete(k.instance);
      else this.idMap.stateMap.set(k.instance, k.state);
    }
    const mapped = new Set(this.idMap.identityMap.values());
    for (const [instance, entry] of trackedDuringFlush) {
      if (mapped.has(instance)) this.trackedEntries.set(instance, entry);
      else this.idMap.stateMap.delete(instance);
    }
  }

  /**
   * Restore instances to the column values captured by
   * {@link capturePreFlushColumnState}, undoing flush's in-place mutations
   * after a rolled-back transaction.
   */
  private restorePreFlushColumnState(
    state: Map<any, PreFlushColumnState>,
  ): void {
    for (const [instance, { columns, foreignKeys, restoreReleased }] of state) {
      restoreReleased();
      for (const col of Object.keys(columns)) {
        instance[col] = columns[col];
      }
      for (const [name, descriptor] of foreignKeys) {
        try {
          if (descriptor) Object.defineProperty(instance, name, descriptor);
          else delete instance[name];
        } catch {
          // A non-configurable property keeps the value the flush gave it.
        }
      }
    }
  }

  /**
   * The properties other than columns that a flush writes a foreign key
   * onto: each @ManyToOne relation property, its `${relation}Id` key and
   * the `fkProperty` it names.
   */
  private foreignKeyPropertyNames(entityClass: ClazzType<any>): string[] {
    const names = new Set<string>();
    for (const field of this.idMap.foreignKeyFields(entityClass)) {
      names.add(field.relation);
      names.add(field.property);
    }
    const manyToOne: any[] = Reflect.getMetadata(MANY_TO_ONE_TOKEN, entityClass) ?? [];
    for (const rel of manyToOne) {
      const keys = fkWriteKeysFromManyToOne(rel, rel.columnName);
      names.add(keys.fkColumn);
      names.add(keys.shadowKey);
      if (keys.fkPropertyKey) names.add(keys.fkPropertyKey);
    }
    return [...names];
  }

  /**
   * Validate all dirty tracked entities and persist queue entries
   * using @Validation decorator metadata. Throws ValidationError
   * on the first failure, aborting flush before any DB write.
   */
  private validateAll(): void {
    // Dirty tracked entities (updates)
    for (const entry of this.trackedEntries.values()) {
      if (entry.readOnly) continue;
      if (!this.shouldDirtyCheck(entry)) continue;
      const diff = this.strategy.diff(
        this.idMap.foreignKeyView(entry.instance, entry.entity),
        entry.snapshot,
        entry.columnNames,
        entry.pkColumns,
      );
      if (diff) {
        EntityValidator.validate(entry.entity, entry.instance);
      }
    }
    // Persist queue (inserts)
    for (const entry of this.persistQueue) {
      EntityValidator.validate(entry.entity, entry.instance);
    }
  }

  /**
   * A read is "canonical" when its result faithfully represents the full,
   * live row: all columns loaded, soft-deleted rows excluded, and the active
   * tenant scope applied. Only canonical reads may populate the identity map;
   * partial (`select`), soft-delete-inclusive (`withDeleted` / `onlyDeleted`),
   * and unscoped (`withoutTenantScope`) reads must not, or they would poison
   * later PK lookups with a downgraded instance.
   */
  private isCanonicalReadOption(option: FindOption<any>): boolean {
    return !(
      option.select ||
      option.withDeleted ||
      option.onlyDeleted ||
      option.withoutTenantScope
    );
  }

  /**
   * Return the already-tracked canonical instance for a freshly loaded row if
   * one exists (preserving object identity), otherwise the row as-is — without
   * ever inserting a new identity-map entry. Used for non-canonical reads.
   */
  private mapThroughExisting(entityClass: ClazzType<any>, instance: any): any {
    try {
      const { pkColumns } = this.idMap.getColumnInfo(entityClass);
      const key = this.idMap.buildIdentityKey(entityClass, instance, pkColumns);
      const existing = this.idMap.identityMap.get(key);
      if (existing && !this.referenceStubs.has(existing)) {
        this.idMap.touch(key);
        return existing;
      }
    } catch {
      // PK column missing (e.g. a `select` that omits the PK) → nothing to map.
    }
    return instance;
  }

  /**
   * Has the tracked entities of `rows` take the values of these rows, as a
   * reference does. A locked row is read to be changed by what it holds now,
   * and the entity may have been loaded before somebody else changed it.
   */
  private takeLockedRows(entityClass: ClazzType<any>, rows: readonly any[]): void {
    for (const row of rows) {
      const tracked = this.mapThroughExisting(entityClass, row);
      if (tracked !== row) this.hydrateReference(entityClass, tracked, row);
    }
  }

  /**
   * Gives the tracked entities of `rows`, and of the rows in their relations,
   * the relation counts that a read asked for. A tracked entity takes the
   * place of the row just read, and only that one has the counts.
   */
  private takeRelationCounts(
    rows: readonly any[],
    properties: readonly string[],
    relations: RelationTree | undefined,
  ): void {
    for (const row of properties.length > 0 ? rows : []) {
      const tracked = this.trackedFor(row);
      for (const property of tracked ? properties : []) tracked[property] = row[property];
    }
    for (const { name, options, children } of relations?.nodes.values() ?? []) {
      const counted = (options?.withCount ?? []).map(({ property }) => property);
      if (counted.length === 0 && !children) continue;
      const related = rows.flatMap((row) => readLoadedRelationValue(row, name) ?? []);
      this.takeRelationCounts(related, counted, children);
    }
  }

  /** The instance that stands for the row of `row` in this buffer, if there is one. */
  private trackedFor(row: any): any {
    const entityClass = row.constructor as ClazzType<any>;
    try {
      const { pkColumns } = this.idMap.getColumnInfo(entityClass);
      return this.idMap.identityMap.get(this.idMap.buildIdentityKey(entityClass, row, pkColumns));
    } catch {
      // A `select` left the key out.
      return undefined;
    }
  }

  private resolveIdentity(entityClass: ClazzType<any>, instance: any, relations?: RelationTree): any {
    this.enterAttempt();
    return this.resolveIdentityGraph(entityClass, instance, new Map(), relations);
  }

  /**
   * Identity-resolve a freshly loaded instance AND its eagerly loaded
   * relation graph.
   *
   * Every loaded M2O / O2O / O2M / M2M child is resolved through the identity
   * map — registered, snapshot-tracked, and given lazy proxies for its own
   * unloaded relations — so a later edit on an eager-loaded child is detected
   * as dirty. On an identity-map hit, the freshly fetched relation values are
   * attached to the canonical instance when it does not have them loaded yet
   * (a hit must not discard relations the caller explicitly fetched).
   *
   * The `resolved` map carries fresh → canonical mappings across the walk so
   * cyclic graphs (child back-references) terminate and duplicate fresh
   * instances of one row collapse to a single canonical instance.
   *
   * `relations` is what the read asked for: it tells a collection that was
   * read in part from a whole one.
   */
  private resolveIdentityGraph(
    entityClass: ClazzType<any>,
    instance: any,
    resolved: Map<any, any>,
    relations?: RelationTree,
  ): any {
    const prior = resolved.get(instance);
    if (prior !== undefined) return prior;

    let key: string;
    try {
      const { pkColumns } = this.idMap.getColumnInfo(entityClass);
      key = this.idMap.buildIdentityKey(entityClass, instance, pkColumns);
    } catch {
      // No usable PK (e.g. a partially selected child) — leave it untouched.
      resolved.set(instance, instance);
      return instance;
    }

    const existing = this.idMap.identityMap.get(key);
    if (existing) {
      resolved.set(instance, existing);
      this.idMap.touch(key);
      // If the mapped instance is an unhydrated getReference() stub, populate
      // it in place from the freshly loaded row and promote it to a fully
      // tracked entity — preserving identity for any FK references already
      // pointing at the stub.
      if (existing !== instance && this.referenceStubs.has(existing)) {
        this.hydrateReference(entityClass, existing, instance);
      }
      this.resolveLoadedRelations(entityClass, instance, existing, resolved, relations);
      return existing;
    }

    // Pre-claim the identity slot BEFORE walking children, so a back-reference
    // to this same row deeper in the graph resolves to THIS instance instead
    // of tracking a duplicate (identity conflict).
    resolved.set(instance, instance);
    this.idMap.identityMap.set(key, instance);
    this.idMap.stateMap.set(instance, EntityState.MANAGED);
    this.resolveLoadedRelations(entityClass, instance, instance, resolved, relations);
    // Track AFTER the children were swapped for canonical instances, so the
    // collection baseline snapshots exactly what the instance now holds.
    this.track(instance);
    this.noteLoaded(instance, this.trackedEntries.get(instance)?.collectionSnapshots ?? []);
    // Read in full, as a reference is, before it answers a findOne().
    if (this.idMap.isPartial(entityClass, instance)) this.referenceStubs.add(instance);
    this.readAgainAfterRollback(instance);
    this.lazyInjector.injectLazyRelations(instance, entityClass);
    return instance;
  }

  /**
   * Walk the LOADED relation values of a freshly loaded instance. Every child
   * is identity-resolved recursively; when the canonical root differs from
   * the fresh one (identity-map hit), freshly fetched relation values are
   * attached to the canonical instance if it lacks them. Unloaded lazy
   * proxies and in-flight loads are never triggered.
   */
  private resolveLoadedRelations(
    entityClass: ClazzType<any>,
    fresh: any,
    canonical: any,
    resolved: Map<any, any>,
    relations?: RelationTree,
  ): void {
    const ctor = fresh?.constructor;
    const cls = (typeof ctor === "function" && ctor !== Object
      ? ctor
      : entityClass) as ClazzType<any>;

    const m2oMeta: any[] = Reflect.getMetadata(MANY_TO_ONE_TOKEN, cls) ?? [];
    for (const rel of m2oMeta) {
      this.resolveSingleRelation(fresh, canonical, rel.columnName, rel.getMappingEntity?.(), resolved, relations?.nodes.get(rel.columnName));
    }
    const o2oMeta: any[] = Reflect.getMetadata(ONE_TO_ONE_TOKEN, cls) ?? [];
    for (const rel of o2oMeta) {
      this.resolveSingleRelation(fresh, canonical, rel.propertyKey, rel.getRelatedEntity?.(), resolved, relations?.nodes.get(rel.propertyKey));
    }
    const o2mMeta: any[] = Reflect.getMetadata(ONE_TO_MANY_TOKEN, cls) ?? [];
    for (const rel of o2mMeta) {
      this.resolveCollectionRelation(fresh, canonical, rel.propertyKey, rel.getRelatedEntity?.(), resolved, relations?.nodes.get(rel.propertyKey));
    }
    const m2mMeta: any[] = Reflect.getMetadata(MANY_TO_MANY_TOKEN, cls) ?? [];
    for (const rel of m2mMeta) {
      this.resolveCollectionRelation(fresh, canonical, rel.propertyKey, rel.getRelatedEntity?.(), resolved, relations?.nodes.get(rel.propertyKey));
    }
  }

  private resolveSingleRelation(
    fresh: any,
    canonical: any,
    prop: string,
    RelatedEntity: ClazzType<any> | undefined,
    resolved: Map<any, any>,
    node: RelationTreeNode | undefined,
  ): void {
    if (!RelatedEntity) return;
    if (!this.idMap.isRegistered(RelatedEntity)) return;
    const val = readLoadedRelationValue(fresh, prop);
    if (val === undefined || Array.isArray(val)) return;
    const child = this.resolveIdentityGraph(RelatedEntity, val, resolved, node?.children);
    if (canonical === fresh) {
      if (child !== val) fresh[prop] = child;
    } else {
      this.attachFreshRelation(canonical, prop, child);
    }
  }

  private resolveCollectionRelation(
    fresh: any,
    canonical: any,
    prop: string,
    RelatedEntity: ClazzType<any> | undefined,
    resolved: Map<any, any>,
    node: RelationTreeNode | undefined,
  ): void {
    if (!RelatedEntity) return;
    if (!this.idMap.isRegistered(RelatedEntity)) return;
    const arr = readLoadedRelationValue(fresh, prop);
    if (!Array.isArray(arr)) return;
    const out = arr.map((item) =>
      item !== null && typeof item === "object"
        ? this.resolveIdentityGraph(RelatedEntity, item, resolved, node?.children)
        : item,
    );
    if (canonical === fresh) {
      // Swap elements in place so the array identity the caller holds stays valid.
      for (let i = 0; i < out.length; i++) arr[i] = out[i];
    } else if (!this.attachFreshRelation(canonical, prop, out)) {
      if (!isReadInPart(node)) this.completeCollection(canonical, prop, out);
      return;
    }
    if (!isReadInPart(node)) return;
    const parts = this.partialCollections.get(canonical);
    if (parts) parts.add(prop);
    else this.partialCollections.set(canonical, new Set([prop]));
  }

  /** By instance, the collections that hold only some of their rows (see {@link isReadInPart}). */
  private readonly partialCollections = new WeakMap<object, Set<string>>();

  /**
   * Gives a collection of `canonical` that was read in part the `rows` of a
   * whole read. One with a row added or taken out that no flush has written
   * stays as it is, as every loaded collection does.
   */
  private completeCollection(canonical: any, prop: string, rows: readonly any[]): void {
    const parts = this.partialCollections.get(canonical);
    const entry = this.trackedEntries.get(canonical);
    const baseline = entry?.collectionSnapshots?.find((snapshot) => snapshot.propertyKey === prop);
    if (!entry || !parts?.has(prop) || !baseline || diffCollection(canonical, baseline)) return;
    const { explicitDirty } = entry;
    // In place: the application may hold the array.
    canonical[prop].splice(0, canonical[prop].length, ...rows);
    // A wrapped collection takes the new rows for a change.
    entry.explicitDirty = explicitDirty;
    entry.collectionSnapshots = entry.collectionSnapshots!.filter((snapshot) => snapshot !== baseline);
    this.captureLoadedCollectionSnapshot(canonical, prop);
  }

  /**
   * Attach a freshly loaded relation value to a canonical (identity-map hit)
   * instance — but ONLY when it does not already have that relation loaded. A
   * loaded value on the canonical instance may carry user edits and always
   * wins. Assigning through an unmaterialized lazy proxy's setter materializes
   * it; a just-materialized collection then gets its change-tracking baseline.
   * Returns whether the value was attached.
   */
  private attachFreshRelation(canonical: any, prop: string, value: any): boolean {
    const desc = Object.getOwnPropertyDescriptor(canonical, prop);
    if (desc && "value" in desc && desc.value !== undefined) return false;
    canonical[prop] = value;
    if (Array.isArray(value)) this.captureLoadedCollectionSnapshot(canonical, prop);
    else this.captureLoadedCounterpart(canonical, prop, value);
    return true;
  }

  /**
   * Copies the column values from a freshly loaded row into an existing
   * getReference() stub and clears its reference mark. Columns the caller
   * wrote on the stub BEFORE hydration (they differ from the PK-only tracked
   * baseline) are kept — they are pending user state — while the tracked
   * snapshot is re-baselined against the DB row, so exactly those writes stay
   * dirty and flush as an UPDATE. Relation properties keep their lazy proxies
   * (only column values are copied). The read may have named a base class:
   * the columns are those of the class `stub` is.
   */
  private hydrateReference(
    readAs: ClazzType<any>,
    stub: any,
    loaded: any,
  ): void {
    const entityClass = rowClassOf(readAs, stub);
    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);
    const entry = this.trackedEntries.get(stub);
    const version = this.idMap.getVersionColumn(entityClass);
    if (
      entry && version && loaded[version] > entry.snapshot[version] &&
      this.strategy.diff(stub, entry.snapshot, columnNames, pkColumns)
    ) {
      // Somebody else changed the row after it was read. The pending change
      // was made against the old version, and its UPDATE has to say so.
      this.referenceStubs.delete(stub);
      return;
    }
    // A relation read with a `select` of its own gives some of the columns,
    // and leaves the rest to the next read.
    const read = columnNames.filter((col) => loaded[col] !== undefined);
    const changed = this.idMap.staleRelations(stub, entityClass);
    for (const col of read) {
      const userWrote =
        entry !== undefined && !deepEquals(stub[col], entry.snapshot[col]);
      if (!userWrote) stub[col] = loaded[col];
    }
    // A loaded relation that the key just read no longer names would write
    // its own key back. One the caller changed is a change to keep.
    const stale = this.idMap.staleRelations(stub, entityClass);
    this.lazyInjector.unload(stub, entityClass, [...stale].filter((relation) => !changed.has(relation)));
    for (const property of this.idMap.computedProperties(stub)) {
      if (loaded[property] !== undefined) stub[property] = loaded[property];
    }
    if (!this.idMap.isPartial(entityClass, loaded)) this.referenceStubs.delete(stub);
    if (entry) {
      entry.snapshot = { ...entry.snapshot, ...this.strategy.snapshot(loaded, read) };
    } else {
      this.track(stub);
    }
    this.readAgainAfterRollback(stub);
  }

  /**
   * `instance` was just read. If that read ran in a transaction which is
   * rolled back later, it may have seen rows the rollback takes back. The
   * instance is then as good as a reference: the next findOne() reads its row
   * instead of answering from the cache, and so does a flush that writes it.
   */
  private readAgainAfterRollback(instance: any): void {
    const { em } = this.ctx;
    ambientSessionFor(em.getConnectionName(), em)?.onRollback(() => {
      // A removed instance is tracked again when it is persisted.
      if (this.trackedEntries.has(instance) || this.removedEntries.has(instance)) {
        this.referenceStubs.add(instance);
      }
    });
  }

  /**
   * Fast check: are there any queued operations (no diff computation)?
   * Used by flush() to avoid expensive dirty-checking when queues are empty.
   */
  private hasQueuedWork(): boolean {
    return this.insertQueue.length > 0
      || this.deleteQueue.length > 0
      || this.persistQueue.length > 0
      || this.bulkUpdateQueue.length > 0
      || this.bulkDeleteQueue.length > 0;
  }

  /**
   * Check if there is any pending work. Merged loop for tracked entries
   * and collection snapshots with early exit on first dirty finding.
   */
  private hasPendingWork(anyUnkeyedTarget = false): boolean {
    if (this.hasQueuedWork()) return true;
    // Single loop: check both column diffs and collection diffs per entry
    for (const entry of this.trackedEntries.values()) {
      if (entry.readOnly || !this.shouldDirtyCheck(entry)) continue;
      const { view, pending } = this.idMap.foreignKeyState(entry.instance, entry.entity);
      // A target without its key yet is a row to insert when the relation
      // cascades. An auto-flush leaves any other one alone: the caller may
      // still persist() it.
      if (
        pending.some(
          ({ field }) => anyUnkeyedTarget || this.cascade.savesTargetOf(entry.entity, field.relation),
        )
      ) {
        return true;
      }
      if (this.strategy.diff(view, entry.snapshot, entry.columnNames, entry.pkColumns)) return true;
      // As for a target without its key: the caller may still persist() a new row.
      for (const diff of this.collectionDiffsOf(entry)) {
        if (anyUnkeyedTarget || this.cascade.canWrite(diff)) return true;
      }
    }
    return false;
  }

  /**
   * Whether a relation of `entry` was changed in a way its columns do not
   * show: rows put into or taken out of a collection, or a target that has
   * no key yet.
   */
  private holdsRelationChange(entry: TrackedEntry): boolean {
    return (
      this.idMap.foreignKeyState(entry.instance, entry.entity).pending.length > 0 ||
      !this.collectionDiffsOf(entry).next().done
    );
  }

  /**
   * Should this entry be dirty-checked? Respects change tracking policy.
   */
  private shouldDirtyCheck(entry: TrackedEntry): boolean {
    if (this.changeTracking === ChangeTrackingPolicy.DEFERRED_EXPLICIT) {
      return entry.explicitDirty === true;
    }
    return true; // DEFERRED_IMPLICIT — always check
  }

  /**
   * Auto-flush if the current flush mode requires it.
   */
  private async autoFlushIfNeeded(): Promise<void> {
    if (this.flushMode !== FlushMode.AUTO && this.flushMode !== FlushMode.ALWAYS) return;
    // A read in a listener, hook or subscriber of the flush sees what the
    // flush has written so far.
    if (this.isInsideFlush()) return;

    // Reads that run at the same time share one flush.
    const { em } = this.ctx;
    const session = ambientSessionFor(em.getConnectionName(), em);
    while (this.autoFlushing && this.autoFlushing.session === session) await this.autoFlushing.done;
    while (this.flushing) await this.flushing;
    if (this.flushMode !== FlushMode.ALWAYS && !this.hasPendingWork()) return;

    if (this.options.logging) this.log("auto-flush triggered", { mode: this.flushMode });
    const autoFlush = { session, done: this.flush() };
    this.autoFlushing = autoFlush;
    try {
      await autoFlush.done;
    } finally {
      if (this.autoFlushing === autoFlush) this.autoFlushing = null;
    }
  }

  /** Structured log for buffer lifecycle events, routed through {@link Logger}. */
  private log(action: string, detail?: Record<string, any>): void {
    const extra = detail ? " " + renderCriteria(detail) : "";
    WriteBuffer.logger.info(`${action}${extra}`);
  }
}
