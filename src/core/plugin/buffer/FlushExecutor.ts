/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../../utils";
import { PluginContext } from "../PluginContext";
import { TrackedEntry, PersistEntry } from "./BufferEntry";
import {
  BufferFlushResult, BufferPluginOptions,
  FlushEventType, FlushEvent, FlushEventListener,
  BulkUpdateEntry, BulkDeleteEntry,
  ResolvedBufferOptions,
} from "./BufferPreview";
import { holdsSameKey, type BufferStrategy } from "./BufferStrategy";
import {
  IdentityMapManager,
  EntityInstance,
  ColumnValueMap,
  PendingForeignKey,
} from "./IdentityMapManager";
import { sameKeyValue } from "../../entity-manager/CompositeKey";
import { InvalidQueryError } from "../../../errors/InvalidQueryError";
import { CascadeProcessor } from "./CascadeProcessor";
import { readLoadedRelationValue } from "./CollectionTracker";
import { InheritanceResolver } from "../../InheritanceResolver";
import type { EntityManager } from "../../EntityManager";
import { MetadataContext } from "../../../metadata/MetadataContext";
import { byTenant, inTenantOf, type InTenant } from "./TenantContext";

/** How many tracked rows one eviction lookup asks for. */
const EVICTION_LOOKUP_SIZE = 500;

/** An instance whose row is written in a tenant context. */
interface RowInTenant extends InTenant {
  entity: ClazzType<any>;
  instance: EntityInstance;
}

/**
 * Executes flush operations: batch INSERT/UPDATE, bulk DML, and flush events.
 *
 * Extracted from WriteBuffer to isolate DML execution concerns.
 */
export class FlushExecutor {
  private readonly ctx: PluginContext;
  private readonly idMap: IdentityMapManager;
  private readonly cascade: CascadeProcessor;
  private readonly options: ResolvedBufferOptions;
  private readonly strategy: BufferStrategy;
  private readonly flushListeners: Map<FlushEventType, FlushEventListener[]>;
  private readonly inheritance = new InheritanceResolver();

  constructor(
    ctx: PluginContext,
    idMap: IdentityMapManager,
    cascade: CascadeProcessor,
    options: ResolvedBufferOptions,
    strategy: BufferStrategy,
    flushListeners: Map<FlushEventType, FlushEventListener[]>,
  ) {
    this.ctx = ctx;
    this.idMap = idMap;
    this.cascade = cascade;
    this.options = options;
    this.strategy = strategy;
    this.flushListeners = flushListeners;
  }

  /**
   * Foreign keys of rows this flush has written whose target had no key yet
   * — a row the flush inserts after them. Written by
   * {@link writePendingForeignKeys} once every insert has run.
   */
  private pendingForeignKeys: Array<PendingForeignKey & RowInTenant> = [];

  /** Starts a flush with no pending foreign keys. */
  resetPendingForeignKeys(): void {
    this.pendingForeignKeys = [];
    this.awaitingKey = new Set();
  }

  /** The instances whose relations hold a row without its key yet. */
  private awaitingKey = new Set<EntityInstance>();

  /** Whether a relation of `instance` held a row without its key when last synced. */
  awaitsForeignKey(instance: EntityInstance): boolean {
    return this.awaitingKey.has(instance);
  }

  /**
   * Writes the foreign keys `instance`'s relations state onto its FK
   * properties before the row is diffed or saved — the buffer writes
   * columns only, so a relation set to an instance, a bare key or `null`
   * would otherwise never reach the row. A target without its key yet is
   * remembered and written after the inserts.
   *
   * `exceptRelation` is a relation whose key the caller assigns itself
   * (the back-reference of a cascaded collection).
   */
  syncForeignKeys(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    exceptRelation?: string,
  ): void {
    const unresolved = this.idMap.syncForeignKeys(instance, entityClass, exceptRelation);
    for (const pending of unresolved) {
      this.pendingForeignKeys.push({ ...pending, entity: entityClass, instance, context: MetadataContext.capture() });
    }
    if (unresolved.length > 0) this.awaitingKey.add(instance);
    else this.awaitingKey.delete(instance);
  }

  /**
   * Has {@link writePendingForeignKeys} give `instance` the key of `target`,
   * the row its `relation` points at. Nothing is written when the row
   * already went out with that key.
   */
  deferForeignKeys(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    relation: string,
    target: EntityInstance,
  ): void {
    for (const field of this.idMap.foreignKeyFields(entityClass)) {
      if (field.relation !== relation) continue;
      this.pendingForeignKeys.push({ field, target, entity: entityClass, instance, context: MetadataContext.capture() });
    }
  }

  /**
   * Writes the foreign keys {@link syncForeignKeys} could not resolve: every
   * row the flush inserts has been written, so each target now has its key.
   * One save per row. A target that still has none was never written by the
   * flush, and the flush fails instead of leaving the key unwritten. A target
   * the relation no longer points at has no say.
   */
  async writePendingForeignKeys(txEm: EntityManager): Promise<void> {
    const pending = this.pendingForeignKeys;
    this.pendingForeignKeys = [];
    const rows = new Map<EntityInstance, RowInTenant>();
    for (const { entity, instance, field, target, context } of pending) {
      // A cascade gave the row to another parent since, and wrote that key.
      if (readLoadedRelationValue(instance, field.relation) !== target) continue;
      const key = this.idMap.referencedKeyOf(target, field);
      if (key === undefined || key === null) {
        const targetName = (field.getTarget() as ClazzType<any>).name;
        throw new InvalidQueryError(
          `${entity.name}.${field.relation} holds a ${targetName} that this flush does not write ` +
            `(it has no key), so the foreign key cannot be set; the flush was rolled back.`,
          `persist() the ${targetName} in the same buffer, or save it first.`,
        );
      }
      if (holdsSameKey(instance[field.property], key)) continue;
      this.idMap.assertSharedKeyAgrees(instance, field, key);
      instance[field.property] = key;
      rows.set(instance, { entity, instance, context });
    }
    for (const row of rows.values()) {
      const { entity, instance } = row;
      const { columnNames } = this.idMap.getColumnInfo(entity);
      // The row went out earlier in this flush, or is tracked: only its key is new.
      const entry = this.idMap.getTrackedEntry(instance);
      if (entry) this.idMap.assertKeepsKey(entry, instance);
      const stored = entry?.snapshot ?? this.idMap.writtenValues(instance) ?? {};
      const data = this.idMap.extractChangedData(entity, instance, columnNames, stored);
      await inTenantOf(row, async () => {
        this.idMap.copySaved(instance, await txEm.save(entity, data), columnNames);
        this.idMap.noteWritten(instance);
      });
    }
  }

  /**
   * Pre-populate ORM-managed columns on each persist entry so the batched
   * multi-row INSERT carries explicit values instead of relying on DB
   * defaults or RETURNING:
   *
   * - `@CreateTimestamp` — set to `now` when unset.
   * - `@UpdateTimestamp` — always set to `now` (matches non-batched save()).
   * - `@Version`         — initialize to 1 when unset.
   *
   * Mutating the instance in place keeps parity with `WriteBuffer.ensureTimestamps` /
   * `ensureVersionIncrement` on the per-row path, so callers observe the
   * same post-flush instance state regardless of which flush strategy ran.
   */
  private injectOrmManagedFields(
    entityClass: ClazzType<any>,
    entries: PersistEntry[],
    now: Date,
  ): void {
    // Resolve through IdentityMapManager, which maps the token value back to
    // the PROPERTY key — after a NamingStrategy the raw token holds the DB
    // column name (e.g. "updated_at"), and writing that onto the instance
    // would leave the real property unset (NULL in the multi-row INSERT).
    const versionCol = this.idMap.getVersionColumn(entityClass);
    const createCol = this.idMap.getCreateTimestampColumn(entityClass);
    const updateCol = this.idMap.getUpdateTimestampColumn(entityClass);
    if (!versionCol && !createCol && !updateCol) return;

    for (const entry of entries) {
      const inst: any = entry.instance;
      if (createCol && (inst[createCol] === undefined || inst[createCol] === null)) {
        inst[createCol] = now;
      }
      if (updateCol) {
        inst[updateCol] = now;
      }
      if (versionCol && (inst[versionCol] === undefined || inst[versionCol] === null)) {
        inst[versionCol] = 1;
      }
    }
  }

  /**
   * Ensure @CreateTimestamp is set on INSERT and @UpdateTimestamp is set on
   * INSERT/UPDATE. `EntityManager.save()` handles the SQL, and the row it
   * returns (`saved`) holds the timestamps the table got. Only when it does
   * not are they set here, so the instance has one either way. Shared by the
   * per-row flush path (via WriteBuffer) and the batched fallback paths.
   */
  ensureTimestamps(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    isInsert: boolean,
    saved?: EntityInstance | null,
  ): void {
    const now = new Date();
    if (isInsert) {
      const createCol = this.idMap.getCreateTimestampColumn(entityClass);
      if (createCol && (instance[createCol] === undefined || instance[createCol] === null)) {
        instance[createCol] = now;
      }
    }
    const updateCol = this.idMap.getUpdateTimestampColumn(entityClass);
    // EntityManager.save() sets this on both INSERT and UPDATE.
    if (updateCol && (saved?.[updateCol] ?? null) === null) instance[updateCol] = now;
  }

  /**
   * Ensure the @Version column is incremented on the instance after a
   * successful UPDATE. MySQL (no RETURNING) may not return the new version,
   * so manually increment when the value still equals the pre-update
   * snapshot. Shared by the per-row flush path (via WriteBuffer) and the
   * batched UPDATE fallback.
   *
   * Limitation: for an instance tracked through `merge()`, the snapshot holds
   * WriteBuffer's forced-dirty Symbol sentinel rather than the old version, so
   * `oldVersion` never equals the instance value and this bump is skipped. The
   * write path's own version write-back covers that case — pinned by
   * __tests__/integration/sqlite/buffer-merge-version.test.ts.
   */
  ensureVersionIncrement(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    snapshot: Record<string, any>,
  ): void {
    const versionCol = this.idMap.getVersionColumn(entityClass);
    if (!versionCol) return;
    const oldVersion = snapshot[versionCol];
    if (oldVersion === undefined || oldVersion === null) return;
    // If the instance still has the old version (RETURNING didn't update it),
    // manually increment — we know the DB did `version = version + 1`.
    if (instance[versionCol] === oldVersion) {
      instance[versionCol] = (oldVersion as number) + 1;
    }
  }

  /**
   * Batch INSERT for multiple entities of the same type.
   * Groups by entity class, inserts each group with saveMany(), writes back
   * generated PKs.
   */
  async flushPersistsBatched(
    txEm: EntityManager,
    persists: PersistEntry[],
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    // Group by entity class
    const groups = new Map<ClazzType<any>, PersistEntry[]>();
    for (const entry of persists) {
      let arr = groups.get(entry.entity);
      if (!arr) {
        arr = [];
        groups.set(entry.entity, arr);
      }
      arr.push(entry);
    }

    // Single `now` per flush pass so every batched row in this flush shares
    // the same wall-clock timestamp (matches intuition for @CreateTimestamp
    // / @UpdateTimestamp on a logical transaction).
    const now = new Date();

    for (const [entityClass, entries] of groups) {
      // #244: inject ORM-managed values up-front so @Version /
      // @CreateTimestamp / @UpdateTimestamp entities ride along in the
      // multi-row INSERT instead of falling back to per-row save().
      this.injectOrmManagedFields(entityClass, entries, now);

      // Fallback to individual saves for: single entry, composite PK, or
      // SQLite (#159). Entities with @Version / @CreateTimestamp /
      // @UpdateTimestamp are no longer disqualified — their values were
      // just injected above. Neither are SINGLE_TABLE / JOINED hierarchies:
      // their rows need the discriminator, and a JOINED child spans two
      // tables, which only save() writes.
      if (
        entries.length === 1 ||
        entries[0].pkColumns.length > 1 ||
        this.ctx.isSqlite?.() ||
        this.writesThroughSave(entityClass)
      ) {
        for (const entry of entries) {
          await this.emitFlushEvent("preInsert", entry.entity, entry.instance);
          await this.cascade.saveReferencedRows(txEm, entry.entity, entry.instance, visited, result);
          this.syncForeignKeys(entry.entity, entry.instance);
          const saveData = this.idMap.extractColumnData(entry.instance, entry.columnNames);
          this.idMap.copySaved(entry.instance, await txEm.save(entry.entity, saveData), entry.columnNames);
          this.idMap.noteWritten(entry.instance);
          result.inserts++;
          visited.add(entry.instance);
          await this.emitFlushEvent("postInsert", entry.entity, entry.instance);
          await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result, "all");
        }
        continue;
      }

      // Emit preInsert BEFORE reading values off the instances — a listener
      // may mutate the entity (audit fields etc.), and the per-row path
      // persists such mutations because it fires the event before save().
      for (const entry of entries) {
        await this.emitFlushEvent("preInsert", entry.entity, entry.instance);
        await this.cascade.saveReferencedRows(txEm, entry.entity, entry.instance, visited, result);
        this.syncForeignKeys(entry.entity, entry.instance);
      }

      // saveMany() builds the multi-row INSERT, so the batch writes what
      // save() writes for each row: column defaults, transformers, JSON
      // values, the tenant column, lifecycle hooks, events and subscribers.
      // It falls back to one row at a time itself where a batch cannot hold
      // the rows (a key the caller set, a key the database does not generate).
      const items = entries.map((entry) =>
        this.idMap.extractColumnData(entry.instance, entry.columnNames),
      );
      const saved = await txEm.saveMany(entityClass, items);
      for (let i = 0; i < entries.length; i++) {
        if (!saved[i]) continue;
        this.idMap.copySaved(entries[i].instance, saved[i], entries[i].columnNames);
        this.idMap.noteWritten(entries[i].instance);
      }

      result.inserts += entries.length;
      for (const entry of entries) {
        visited.add(entry.instance);
        await this.emitFlushEvent("postInsert", entry.entity, entry.instance);
        await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result, "all");
      }
    }
  }

  /**
   * The persisted instances whose caller-chosen key names a row that already
   * exists. Asked before any of them is written, so the answer reflects the
   * table as the flush found it.
   */
  async existingPersists(
    txEm: EntityManager,
    persists: PersistEntry[],
  ): Promise<Set<EntityInstance>> {
    const existing = new Set<EntityInstance>();
    for (const entry of persists) {
      if (
        await this.idMap.rowExistsForChosenKey(txEm, entry.entity, entry.instance, entry.pkColumns)
      ) {
        existing.add(entry.instance);
      }
    }
    return existing;
  }

  /**
   * Writes a persisted instance whose row already exists: `save()` updates
   * it, so the flush reports an update and fires the update events, with
   * every non-key column as the changed data (the instance has no snapshot
   * to diff against).
   */
  async flushPersistedUpdate(
    txEm: EntityManager,
    entry: PersistEntry,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    if (visited.has(entry.instance)) return;
    await this.cascade.saveReferencedRows(txEm, entry.entity, entry.instance, visited, result);
    this.syncForeignKeys(entry.entity, entry.instance);
    const changed = (): ColumnValueMap => {
      const data = this.idMap.extractColumnData(entry.instance, entry.columnNames);
      for (const pk of entry.pkColumns) delete data[pk];
      return data;
    };
    await this.emitFlushEvent("preUpdate", entry.entity, entry.instance, changed());
    const saveData = this.idMap.extractColumnData(entry.instance, entry.columnNames);
    const saved = await txEm.save(entry.entity, saveData);
    this.idMap.copySaved(entry.instance, saved, entry.columnNames);
    this.ensureTimestamps(entry.entity, entry.instance, false, saved);
    this.idMap.noteWritten(entry.instance);
    result.updates++;
    visited.add(entry.instance);
    await this.emitFlushEvent("postUpdate", entry.entity, entry.instance, changed());
    await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result, "missing");
  }

  /** An entity in a SINGLE_TABLE or JOINED hierarchy, which the multi-row INSERT cannot write. */
  private writesThroughSave(entityClass: ClazzType<any>): boolean {
    const strategy = this.inheritance.getStrategy(entityClass);
    return strategy === "SINGLE_TABLE" || strategy === "JOINED";
  }

  /**
   * What a tracked row has to UPDATE. The rows it references are saved
   * first when it has something to write, so the diff states their keys.
   */
  async diffAfterReferencedRows(
    txEm: EntityManager,
    entry: TrackedEntry,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<ColumnValueMap | null> {
    const diff = (): ColumnValueMap | null =>
      this.strategy.diff(entry.instance, entry.snapshot, entry.columnNames, entry.pkColumns);
    const own = diff();
    if (!own && !this.awaitsForeignKey(entry.instance)) return null;
    if (!(await this.cascade.saveReferencedRows(txEm, entry.entity, entry.instance, visited, result))) {
      return own;
    }
    this.syncForeignKeys(entry.entity, entry.instance);
    this.idMap.assertKeepsKey(entry, entry.instance);
    return diff();
  }

  /**
   * Batch UPDATE for multiple dirty entities of the same type: one
   * `saveMany()` per entity class, which writes the rows in batched UPDATE
   * statements with save()'s semantics (validation, hooks, subscribers,
   * write transforms, `@Version` / `@UpdateTimestamp`, tenant and subtype
   * predicates, the affected-row check). Each instance is then synced as
   * the per-row path syncs it.
   */
  async flushUpdatesBatched(
    txEm: EntityManager,
    sortedTracked: TrackedEntry[],
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    // Collect dirty entries
    const dirtyEntries: { entry: TrackedEntry; diff: ColumnValueMap }[] = [];
    for (const entry of sortedTracked) {
      if (visited.has(entry.instance)) continue;
      const diff = await this.diffAfterReferencedRows(txEm, entry, visited, result);
      if (diff) {
        dirtyEntries.push({ entry, diff });
      }
    }

    if (dirtyEntries.length === 0) return;

    // Group by entity class
    const groups = new Map<ClazzType<any>, { entry: TrackedEntry; diff: ColumnValueMap }[]>();
    for (const item of dirtyEntries) {
      let arr = groups.get(item.entry.entity);
      if (!arr) {
        arr = [];
        groups.set(item.entry.entity, arr);
      }
      arr.push(item);
    }

    for (const [entityClass, rawItems] of groups) {
      // Skip anything a previous group's cascade already wrote (and
      // re-baselined) this flush — its precomputed diff is stale and writing
      // it again would double the UPDATE and the flush-event pairs.
      const items = rawItems.filter(({ entry }) => !visited.has(entry.instance));
      if (items.length === 0) continue;

      // preUpdate fires before the instance is read, as on the per-row path,
      // so listener mutations ride along.
      for (const { entry, diff } of items) {
        await this.emitFlushEvent("preUpdate", entry.entity, entry.instance, diff);
      }
      const saveData = items.map(({ entry }) =>
        this.idMap.extractChangedData(entityClass, entry.instance, entry.columnNames, entry.snapshot),
      );
      const saved = await txEm.saveMany(entityClass, saveData);
      items.forEach(({ entry }, i) => {
        this.idMap.copySaved(entry.instance, saved[i], entry.columnNames);
        // Keep the instance's @Version / @UpdateTimestamp consistent with
        // the row just written (MySQL without RETURNING does not report
        // them back), as the per-row flush path does.
        this.ensureVersionIncrement(entry.entity, entry.instance, entry.snapshot);
        this.ensureTimestamps(entry.entity, entry.instance, false, saved[i]);
        // As on the per-row path: a relation that reaches the row again in
        // this flush must not write it a second time.
        this.idMap.rebaselineSnapshot(entry);
      });

      result.updates += items.length;
      // Mark every batched instance visited BEFORE running cascades, so a
      // cascade from one item cannot re-write a same-batch sibling (its
      // stale snapshot would otherwise look dirty).
      for (const { entry } of items) visited.add(entry.instance);
      for (const { entry, diff } of items) {
        await this.emitFlushEvent("postUpdate", entry.entity, entry.instance, diff);
        await this.cascade.processCascadeInsertUpdate(txEm, entry.entity, entry.instance, visited, result);
      }
    }
  }

  /**
   * Execute a bulk UPDATE statement.
   *
   * Delegates to `EntityManager.update`, the single canonical write path, so
   * operator WHERE clauses (`{ age: { gte: 18 } }`), NamingStrategy column
   * mapping (camelCase property → snake_case column), tenant scoping, and
   * `@UpdateTimestamp` injection are all handled uniformly. The previous
   * hand-rolled `col = ?` builder bound operator objects directly as `?`
   * parameters (broken SQL) and used the property name as the column name
   * (ignoring the NamingStrategy).
   */
  async executeBulkUpdate(
    txEm: EntityManager,
    entry: BulkUpdateEntry,
  ): Promise<void> {
    await txEm.update(entry.entity, entry.where as any, entry.set as any);
  }

  /**
   * Execute a bulk DELETE statement.
   *
   * Delegates to `EntityManager.delete` for the same reasons as
   * {@link executeBulkUpdate}: operator WHERE support, NamingStrategy column
   * mapping, and tenant scoping via the canonical write path.
   */
  async executeBulkDelete(
    txEm: EntityManager,
    entry: BulkDeleteEntry,
  ): Promise<void> {
    await txEm.delete(entry.entity, entry.where as any);
  }

  /**
   * After a bulk UPDATE, reconcile the in-memory identity map with the DB.
   *
   * For a plain equality WHERE + plain scalar SET, matchesWhere() reproduces
   * the DB's row selection, so matching instances are synced in place (apply
   * SET values + re-snapshot), and one it cannot tell about is detached. For
   * an operator/combinator WHERE (or a raw-`Sql` SET value) the row selection
   * is resolved by the database and cannot be reproduced faithfully in memory
   * — so every tracked instance of this entity is conservatively detached,
   * forcing the next read to reload fresh instead of serving a stale
   * identity-map hit.
   *
   * The UPDATE also bumps `@Version` and stamps `@UpdateTimestamp` on every
   * row it matches, values the SET does not name. Those are read back for
   * the synced instances: an instance left on its old version would make
   * the buffer's next write of it fail its own version check.
   *
   * Only the columns the UPDATE wrote are re-baselined. Another one may hold
   * a change the flush did not write, of an entity not marked dirty.
   *
   * An entity whose primary key the SET changes is tracked under the new one.
   * Returns the relations that still name the row a foreign key held before.
   */
  async syncTrackedAfterBulkUpdate(
    txEm: EntityManager,
    entry: BulkUpdateEntry,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): Promise<Array<{ tracked: TrackedEntry; relations: string[] }>> {
    if (!this.idMap.isPureEqualityWhere(entry.where) || !this.idMap.isPlainSetData(entry.set)) {
      this.detachAllTrackedOfEntity(entry.entity, trackedEntries);
      return [];
    }
    const synced = new Map<TrackedEntry, string[]>();
    for (const tracked of [...trackedEntries.values()]) {
      if (!this.idMap.coveredBy(entry.entity, tracked) || !this.idMap.inCurrentTenant(tracked)) continue;
      const matches = this.idMap.matchesWhere(
        tracked,
        this.idMap.asHeldBy(entry.entity, tracked.entity, entry.where),
      );
      if (matches === undefined) this.idMap.detachTracked(tracked.instance, trackedEntries);
      if (!matches) continue;
      const set = this.idMap.asHeldBy(entry.entity, tracked.entity, entry.set);
      Object.assign(tracked.instance, set);
      synced.set(tracked, Object.keys(set));
    }
    const managed = await this.readBackManagedColumns(txEm, entry.entity, [...synced.keys()]);
    for (const [tracked, set] of synced) {
      const written = new Set([...set, ...managed]);
      const columns = tracked.columnNames.filter((col) => written.has(col));
      tracked.snapshot = { ...tracked.snapshot, ...this.strategy.snapshot(tracked.instance, columns) };
      if (tracked.pkColumns.some((pk) => written.has(pk))) this.idMap.rekey(tracked, trackedEntries);
    }
    return [...synced].map(([tracked, set]) => {
      const stale = this.idMap.staleRelations(tracked.instance, tracked.entity);
      const named = this.idMap.foreignKeyFields(tracked.entity).filter((field) => set.includes(field.property));
      return { tracked, relations: [...new Set(named.map((field) => field.relation))].filter((r) => stale.has(r)) };
    });
  }

  /**
   * Copies the `@Version` and `@UpdateTimestamp` values a criteria UPDATE
   * wrote onto the tracked instances of the rows it matched, and returns
   * the names of those columns.
   */
  private async readBackManagedColumns(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    synced: readonly TrackedEntry[],
  ): Promise<string[]> {
    const managed = [
      this.idMap.getVersionColumn(entityClass),
      this.idMap.getUpdateTimestampColumn(entityClass),
    ].filter((col): col is string => col !== null);
    if (managed.length === 0) return managed;
    for (const tracked of synced) {
      const row = await this.idMap.ownRow(txEm, tracked.entity, {
        where: this.idMap.buildPkWhere(tracked.instance, tracked.pkColumns) as any,
        withDeleted: true,
      });
      if (!row) continue;
      for (const col of managed) {
        tracked.instance[col] = row[col];
      }
    }
    return managed;
  }

  /**
   * After a bulk DELETE, evict tracked instances whose rows were removed.
   *
   * A plain equality WHERE evicts exactly the matching tracked instances; an
   * operator/combinator WHERE conservatively detaches every tracked instance of
   * this entity (the DB decided which rows were deleted, and keeping any stale
   * identity-map entry risks a later phantom cache hit).
   */
  evictTrackedAfterBulkDelete(
    entry: BulkDeleteEntry,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): void {
    this.evictTrackedMatching(entry.entity, entry.where, trackedEntries);
  }

  /**
   * Evict the Identity-Map entries a DELETE of `entity` WHERE `where` removed.
   *
   * A plain equality WHERE evicts the matching tracked instances, and those
   * only the database can tell about; an operator/combinator WHERE
   * conservatively detaches every tracked instance of
   * this entity (the DB decided which rows were deleted, and keeping a stale
   * identity-map entry risks a later phantom cache hit of a deleted row).
   *
   * Shared by the bulk-DELETE path and the regular queued-DELETE path
   * (`buf.delete(entity, criteria)` and cascade deletes) so both keep the
   * first-level cache consistent with the database.
   *
   * `ownRow` says that the DELETE removed the row of one instance of
   * `entity` (see {@link IdentityMapManager.coveredBy}).
   */
  evictTrackedMatching(
    entity: ClazzType<any>,
    where: ColumnValueMap,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
    ownRow = false,
  ): void {
    if (!this.idMap.isPureEqualityWhere(where)) {
      this.detachAllTrackedOfEntity(entity, trackedEntries);
      return;
    }
    const toEvict: EntityInstance[] = [];
    for (const tracked of trackedEntries.values()) {
      if (!this.idMap.coveredBy(entity, tracked, ownRow) || !this.idMap.inCurrentTenant(tracked)) continue;
      const held = this.idMap.asHeldBy(entity, tracked.entity, where);
      if (this.idMap.matchesWhere(tracked, held) !== false) toEvict.push(tracked.instance);
    }
    for (const instance of toEvict) {
      this.idMap.detachTracked(instance, trackedEntries);
    }
  }

  /**
   * Evicts the tracked instances of `classes` whose rows are gone. `delete()`
   * cascades to rows the flush never names, so the table is asked which of
   * the tracked ones are left.
   */
  async evictGoneRows(
    txEm: EntityManager,
    classes: Iterable<ClazzType<any>>,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): Promise<void> {
    const lookUps = [...classes].flatMap((entity) =>
      byTenant([...trackedEntries.values()].filter((entry) => this.idMap.coveredBy(entity, entry)), new Map())
        .map((tenant) => ({ ...tenant, entity })));
    for (const lookUp of lookUps) {
      const { entity, entries: candidates } = lookUp;
      for (let i = 0; i < candidates.length; i += EVICTION_LOOKUP_SIZE) {
        const chunk = candidates.slice(i, i + EVICTION_LOOKUP_SIZE);
        const { pkColumns } = chunk[0];
        const lookups =
          pkColumns.length === 1
            ? [{ [pkColumns[0]]: chunk.map((entry) => entry.instance[pkColumns[0]]) }]
            : chunk.map((entry) => this.idMap.buildPkWhere(entry.instance, pkColumns));
        const left: EntityInstance[] = [];
        for (const where of lookups) {
          left.push(
            ...(await inTenantOf(lookUp, () => txEm.find(entity, {
              where,
              select: pkColumns,
              withDeleted: true,
              withoutTenantScope: true,
            } as any))),
          );
        }
        for (const entry of chunk) {
          const keySpace = this.idMap.keySpaceOf(entity, entry.instance);
          const exists = left.some(
            (row) =>
              this.idMap.keySpaceOf(entity, row) === keySpace &&
              pkColumns.every((pk) => sameKeyValue(row[pk], entry.instance[pk])),
          );
          if (!exists) this.idMap.detachTracked(entry.instance, trackedEntries);
        }
      }
    }
  }

  /**
   * Detach every tracked instance of a given entity class — used to
   * conservatively invalidate the identity map after a bulk op whose WHERE
   * clause cannot be matched precisely in memory.
   */
  private detachAllTrackedOfEntity(
    entity: ClazzType<any>,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): void {
    const toDetach: EntityInstance[] = [];
    for (const tracked of trackedEntries.values()) {
      if (this.idMap.coveredBy(entity, tracked) && this.idMap.inCurrentTenant(tracked)) toDetach.push(tracked.instance);
    }
    for (const instance of toDetach) {
      this.idMap.detachTracked(instance, trackedEntries);
    }
  }

  /**
   * Emit a flush event to registered listeners.
   */
  async emitFlushEvent(
    type: FlushEventType,
    entity: ClazzType<any>,
    instance?: EntityInstance,
    data?: ColumnValueMap,
    criteria?: ColumnValueMap,
  ): Promise<void> {
    const listeners = this.flushListeners.get(type);
    if (!listeners || listeners.length === 0) return;
    const event: FlushEvent = { type, entity, instance, data, criteria };
    for (const listener of listeners) {
      await listener(event);
    }
  }
}
