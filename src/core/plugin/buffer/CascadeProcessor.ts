/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../../utils";
import { ONE_TO_MANY_TOKEN, OneToManyMetadata } from "../../../decorators/OneToMany";
import { ONE_TO_ONE_TOKEN } from "../../../decorators/OneToOne";
import { MANY_TO_MANY_TOKEN } from "../../../decorators/ManyToMany";
import { MANY_TO_ONE_TOKEN } from "../../../decorators/ManyToOne";
import { hasCascade } from "../../../types/CascadeType";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import { PluginContext } from "../PluginContext";
import { runAtCallSite } from "../../entity-manager/call-site";
import { TrackedEntry, DeleteEntry } from "./BufferEntry";
import {
  BufferFlushResult,
  BufferPluginOptions,
  BufferPreviewEntry,
  ResolvedBufferOptions,
  buildSavePreviewEntry,
} from "./BufferPreview";
import { CollectionDiff, CounterpartRelation } from "./CollectionTracker";
import {
  resolveFkColumn,
  resolveFkWriteKeys,
  assignFkValue,
  readLoadedRelationValue,
  FkWriteKeys,
} from "./CollectionTracker";
import {
  IdentityMapManager,
  EntityInstance,
  ColumnValueMap,
  ForeignKeyField,
} from "./IdentityMapManager";
import type { EntityManager } from "../../EntityManager";
import type { FlushEventType } from "./BufferPreview";
import { compositeKeyOf } from "../../entity-manager/CompositeKey";

/**
 * Flush-time collaborators supplied by WriteBuffer after construction —
 * CascadeProcessor is built before FlushExecutor, so these arrive via
 * {@link CascadeProcessor.attachFlushHooks}. They let a cascade UPDATE of a
 * tracked child emit the same flush-event pair and @Version/@UpdateTimestamp
 * instance sync as the dirty-tracked flush pass.
 */
export interface CascadeFlushHooks {
  emitFlushEvent(
    type: FlushEventType,
    entity: ClazzType<any>,
    instance?: EntityInstance,
    data?: ColumnValueMap,
  ): Promise<void>;
  ensureVersionIncrement(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    snapshot: Record<string, any>,
  ): void;
  ensureTimestamps(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    isInsert: boolean,
  ): void;
  syncForeignKeys(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    exceptRelation?: string,
  ): void;
  deferForeignKeys(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    relation: string,
    target: EntityInstance,
  ): void;
  /** Whether a relation of `instance` held a row without its key when last synced. */
  awaitsForeignKey(instance: EntityInstance): boolean;
}

/**
 * Children added to some tracked parent's O2M collection during a flush,
 * indexed by instance identity and by PK (per child entity name). Used to spare
 * reparented children from orphan removal — a child moved from parent A to
 * parent B appears in A.removed AND B.added, and must not be deleted.
 */
export interface ReparentedChildren {
  instances: Set<EntityInstance>;
  pks: Map<string, Set<any>>;
}

/**
 * Own-descriptor data read: returns the property value only when it is a
 * plain data property, so no accessor (e.g. a lazy-load getter) can fire.
 * Unlike {@link readLoadedRelationValue} this returns scalars — it exists for
 * FK shadow keys, which hold raw PK values.
 */
function readOwnDataValue(instance: any, propertyKey: string): any {
  if (instance === null || typeof instance !== "object") return undefined;
  const desc = Object.getOwnPropertyDescriptor(instance, propertyKey);
  if (!desc || !("value" in desc)) return undefined;
  return desc.value;
}

/**
 * The key a cascade gives one child from its parent, for
 * {@link CascadeProcessor.saveCascadeChild}.
 */
interface CascadeChildKey {
  /** Whether writing the key onto the child changed it. */
  changed: boolean;
  /** Writes the key onto the child's save payload. */
  assign: (target: ColumnValueMap) => void;
  /** The key as a flush event's diff states it. */
  diff: ColumnValueMap;
  /** The child's relation the key belongs to. */
  relation?: string;
}

/**
 * Handles cascade insert/update/delete propagation for WriteBuffer.
 *
 * Walks @OneToMany, @OneToOne, and @ManyToMany relation metadata
 * to propagate persist/remove operations to related entities.
 */
export class CascadeProcessor {
  private readonly ctx: PluginContext;
  private readonly idMap: IdentityMapManager;
  private readonly options: ResolvedBufferOptions;
  private flushHooks?: CascadeFlushHooks;

  constructor(
    ctx: PluginContext,
    idMap: IdentityMapManager,
    options: ResolvedBufferOptions,
  ) {
    this.ctx = ctx;
    this.idMap = idMap;
    this.options = options;
  }

  /** Wire the flush-time collaborators (see {@link CascadeFlushHooks}). */
  attachFlushHooks(hooks: CascadeFlushHooks): void {
    this.flushHooks = hooks;
  }

  /** Entity instances the running flush inserted through a cascade. */
  private insertedThisFlush = new Set<EntityInstance>();

  /** The instances `persist()` queued, which the running flush inserts itself. */
  private queued: ReadonlySet<EntityInstance> = new Set();

  /** The instances whose referenced rows are being saved, ahead of their own write. */
  private saving = new Set<EntityInstance>();

  /** Starts a flush of the `queued` instances, with no cascade insert recorded. */
  beginFlush(queued: Iterable<EntityInstance>): void {
    this.insertedThisFlush = new Set();
    this.saving = new Set();
    this.queued = new Set(queued);
  }

  /**
   * Points each queued instance that one of `parents` holds in a cascading
   * `@OneToMany`, or on the inverse side of a cascading `@OneToOne`, at that
   * parent, before anything is written. The persist step inserts the
   * instance, so it is the step that needs its key.
   */
  linkQueuedChildren(parents: Iterable<{ entity: ClazzType<any>; instance: EntityInstance }>): void {
    for (const { child, relation, parent } of this.queuedChildrenOf(parents, this.queued)) {
      this.idMap.pointRelationAt(child, relation, parent);
    }
  }

  /**
   * The foreign keys {@link linkQueuedChildren} gives the `queued`
   * instances, for `preview()`: only the keys already known, with no
   * instance changed.
   */
  previewQueuedKeys(
    parents: Iterable<{ entity: ClazzType<any>; instance: EntityInstance }>,
    queued: ReadonlySet<EntityInstance>,
  ): Map<EntityInstance, ColumnValueMap> {
    const keys = new Map<EntityInstance, ColumnValueMap>();
    for (const { child, childEntity, relation, parent } of this.queuedChildrenOf(parents, queued)) {
      const key: ColumnValueMap = keys.get(child) ?? {};
      for (const field of this.keyFieldsOf(childEntity, relation)) {
        const value = this.idMap.referencedKeyOf(parent, field);
        if (value !== undefined && value !== null) key[field.property] = value;
      }
      keys.set(child, key);
    }
    return keys;
  }

  private *queuedChildrenOf(
    parents: Iterable<{ entity: ClazzType<any>; instance: EntityInstance }>,
    queued: ReadonlySet<EntityInstance>,
  ): Generator<{ child: EntityInstance; childEntity: ClazzType<any>; relation: string; parent: EntityInstance }> {
    if (!this.options.cascade.persist || queued.size === 0) return;
    for (const { entity, instance } of parents) {
      const relations: OneToManyMetadata<any>[] = Reflect.getMetadata(ONE_TO_MANY_TOKEN, entity) ?? [];
      for (const rel of relations) {
        if (!hasCascade(rel.cascade, "insert") && !hasCascade(rel.cascade, "update")) continue;
        const children = readLoadedRelationValue(instance, rel.propertyKey);
        if (!Array.isArray(children)) continue;
        const childEntity = rel.getRelatedEntity();
        if (this.keyFieldsOf(childEntity, rel.mappedBy).length === 0) continue;
        for (const child of children) {
          if (queued.has(child)) yield { child, childEntity, relation: rel.mappedBy, parent: instance };
        }
      }
      for (const rel of this.savedCounterparts(entity)) {
        const child = readLoadedRelationValue(instance, rel.property);
        if (queued.has(child)) {
          yield { child, childEntity: rel.relatedEntity, relation: rel.relation, parent: instance };
        }
      }
    }
  }

  /** The foreign key fields of `ChildEntity` that hold the key of `relation`. */
  private keyFieldsOf(ChildEntity: ClazzType<any>, relation: string): ForeignKeyField[] {
    return this.idMap.foreignKeyFields(ChildEntity).filter((field) => field.relation === relation);
  }

  /**
   * Leaves a child to the write that is due for it: the persist step, for
   * one `persist()` queued, or the save that is writing the rows it
   * references first. The child only takes the key of the parent the
   * cascade reached it from; when its row went out before that parent had a
   * key, the key is written after the inserts. False for a child with no
   * write due, or whose key no property holds.
   */
  private leaveToOwnWrite(
    child: EntityInstance,
    relation: string | undefined,
    parent: EntityInstance,
  ): boolean {
    if (!relation || !(this.queued.has(child) || this.saving.has(child))) return false;
    // The class it was queued under, which may be a subclass of the one the
    // collection declares.
    const entityClass = child.constructor as ClazzType<any>;
    if (this.keyFieldsOf(entityClass, relation).length === 0) return false;
    this.idMap.pointRelationAt(child, relation, parent);
    this.flushHooks?.deferForeignKeys(entityClass, child, relation, parent);
    return true;
  }

  /**
   * The entity instances the last flush inserted through a cascade, in
   * insert order. The buffer tracks them once that flush commits.
   */
  cascadeInserted(): EntityInstance[] {
    return [...this.insertedThisFlush];
  }

  private recordCascadeInsert(entityClass: ClazzType<any>, child: EntityInstance): void {
    // A plain object pushed into a collection is saved but has no entity
    // class to be tracked by.
    if (child instanceof entityClass) this.insertedThisFlush.add(child);
  }

  /**
   * Assign the parent PK to every FK write target of `child`, reporting
   * whether any target actually changed. The report matters for tracked
   * children whose FK property is not the target the cascade writes (an
   * explicit `fkProperty` besides the `${relation}Id` shadow): the snapshot
   * diff alone may not see the reparent, and the write would be skipped as
   * "clean".
   */
  private assignFkDetectingChange(
    child: EntityInstance,
    keys: FkWriteKeys,
    parentPk: any,
  ): boolean {
    // Never READ keys.fkColumn here: its legacy fallback is the relation
    // property itself, where a read fires the lazy-load getter (a hidden
    // query mid-flush) and returns a Promise that would always compare as
    // "changed". Detection only needs the keys em.save actually resolves the
    // FK from — the shadow accessor and the explicit fkProperty — read via
    // own-descriptor so no getter can fire.
    const beforeShadow = readOwnDataValue(child, keys.shadowKey);
    const beforeProp =
      keys.fkPropertyKey !== undefined
        ? readOwnDataValue(child, keys.fkPropertyKey)
        : undefined;
    assignFkValue(child, keys, parentPk);
    return (
      beforeShadow !== parentPk ||
      (keys.fkPropertyKey !== undefined && beforeProp !== parentPk)
    );
  }

  /**
   * Writes a key over several columns onto `child` (see
   * `oneToManyCompositeKey`), reporting whether any of its properties
   * changed. Read through own descriptors, as {@link assignFkDetectingChange}
   * does, so no getter fires.
   */
  private assignKeyDetectingChange(child: EntityInstance, key: ColumnValueMap): boolean {
    let changed = false;
    for (const [property, value] of Object.entries(key)) {
      if (readOwnDataValue(child, property) !== value) changed = true;
      child[property] = value;
    }
    return changed;
  }

  /**
   * How the children of OneToMany `relation` of `instance` receive its key:
   * a function that writes the key onto one child and describes the write
   * for {@link saveCascadeChild}. The key is written to each child property
   * that holds one of its columns, and the child's own relation is pointed
   * at `instance`.
   */
  private childKeyAssigner(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
    relation: string,
  ): (child: EntityInstance) => CascadeChildKey {
    const parts = this.idMap.oneToManyKeyParts(entityClass, ChildEntity, mappedBy);
    const parentPk = parts
      ? undefined
      : this.idMap.requireOneToManyParentKey(instance, entityClass, ChildEntity, mappedBy, relation);
    const [field] = this.keyFieldsOf(ChildEntity, mappedBy);
    const key = parts
      ? this.idMap.requireOneToManyCompositeKey(instance, entityClass, parts, relation)
      : field && { [field.property]: parentPk };
    if (key) return (child) => this.giveKey(child, ChildEntity, mappedBy, instance, key);
    // A foreign key held in the relation property itself.
    const keys = resolveFkWriteKeys(mappedBy, ChildEntity);
    return (child) => ({
      changed: this.assignFkDetectingChange(child, keys, parentPk),
      assign: (target) => assignFkValue(target, keys, parentPk),
      diff: { [keys.fkColumn]: parentPk },
      relation: mappedBy,
    });
  }

  /** Writes `key`, by property, onto `child` and points its `relation` at `parent`. */
  private giveKey(
    child: EntityInstance,
    ChildEntity: ClazzType<any>,
    relation: string,
    parent: EntityInstance,
    key: ColumnValueMap,
  ): CascadeChildKey {
    this.idMap.assertCascadeKeyAgrees(child, ChildEntity, relation, key);
    const changed = this.assignKeyDetectingChange(child, key);
    this.idMap.pointRelationAt(child, relation, parent);
    return { changed, assign: (target) => Object.assign(target, key), diff: key, relation };
  }

  /**
   * Saves the rows `instance` references through a cascading `@OneToOne`,
   * ahead of its own write, so their keys go into its row. The caller syncs
   * the foreign keys of `instance` when this reports a save.
   *
   * A target `persist()` queued is left to the persist step. One that is
   * reached again from its own relations is not saved twice: `instance` is
   * marked as being saved until its targets are written.
   */
  async saveReferencedRows(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
    exceptRelation?: string,
  ): Promise<boolean> {
    if (!this.options.cascade.persist || this.saving.has(instance)) return false;
    let saved = false;
    for (const rel of this.cascadingTargets(entityClass)) {
      if (rel.propertyKey === exceptRelation) continue;
      const related = readLoadedRelationValue(instance, rel.propertyKey);
      if (!related || Array.isArray(related)) continue;
      if (this.queued.has(related) || this.saving.has(related) || visited.has(related)) continue;
      visited.add(related);

      const RelatedEntity = rel.getRelatedEntity();
      const tracked = this.idMap.getTrackedEntry(related) !== undefined;
      this.saving.add(instance);
      try {
        await this.saveCascadeChild(txEm, RelatedEntity, related, visited, result);
        await this.processCascadeInsertUpdate(
          txEm, RelatedEntity, related, visited, result, !tracked,
        );
      } finally {
        this.saving.delete(instance);
      }
      saved = true;
    }
    return saved;
  }

  /** The `@OneToOne` relations a save writes the target of before the row itself. */
  private cascadingTargets(
    entityClass: ClazzType<any>,
  ): Array<{ propertyKey: string; getRelatedEntity: () => ClazzType<any> }> {
    const relations: any[] = Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];
    const counterparts = this.idMap.counterpartRelations(entityClass);
    return relations.filter(
      (rel) =>
        (hasCascade(rel.option?.cascade, "insert") || hasCascade(rel.option?.cascade, "update")) &&
        !counterparts.some((c) => c.property === rel.propertyKey),
    );
  }

  /** Whether a save of `entityClass` writes the target of `relation` first. */
  savesTargetOf(entityClass: ClazzType<any>, relation: string): boolean {
    return (
      this.options.cascade.persist &&
      this.cascadingTargets(entityClass).some((rel) => rel.propertyKey === relation)
    );
  }

  /**
   * Saves the row on the inverse side of a `@OneToOne` of `instance`, with
   * the key of `instance`, which has been written.
   *
   * A tracked row the relation already held when the buffer last saw it
   * keeps its key: its owning side may have been pointed elsewhere since.
   */
  private async saveCounterpart(
    txEm: EntityManager,
    instance: EntityInstance,
    rel: CounterpartRelation,
    related: EntityInstance,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    const { relatedEntity: RelatedEntity, relation } = rel;
    const tracked = this.idMap.getTrackedEntry(related) !== undefined;
    const kept =
      tracked &&
      this.idMap
        .getTrackedEntry(instance)
        ?.collectionSnapshots?.some(
          (snap) => snap.propertyKey === rel.property && snap.originalItems.has(related),
        );
    if (kept ? this.saving.has(related) : this.leaveToOwnWrite(related, relation, instance)) return;
    const seen = visited.has(related);
    if (seen && !tracked) return;
    visited.add(related);

    let childKey: CascadeChildKey | undefined;
    if (!kept) {
      const key: ColumnValueMap = {};
      for (const field of this.keyFieldsOf(RelatedEntity, relation)) {
        key[field.property] = this.idMap.referencedKeyOf(instance, field);
      }
      childKey = this.giveKey(related, RelatedEntity, relation, instance, key);
    }
    await this.saveCascadeChild(txEm, RelatedEntity, related, visited, result, childKey);
    if (seen) return;
    await this.processCascadeInsertUpdate(txEm, RelatedEntity, related, visited, result, !tracked);
  }

  /** Writes the row a tracked entity was given on the inverse side of a `@OneToOne`. */
  async processCounterpartDiff(
    txEm: EntityManager,
    parentEntry: TrackedEntry,
    diff: CollectionDiff,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    const rel = this.savedCounterparts(parentEntry.entity).find(
      (r) => r.property === diff.snapshot.propertyKey,
    );
    if (!rel) return;
    for (const related of diff.added) {
      await this.saveCounterpart(txEm, parentEntry.instance, rel, related, visited, result);
    }
  }

  /** The inverse sides of a `@OneToOne` of `entityClass` a flush writes the row of. */
  savedCounterparts(entityClass: ClazzType<any>): CounterpartRelation[] {
    if (!this.options.cascade.persist) return [];
    return this.idMap
      .counterpartRelations(entityClass)
      .filter((rel) => hasCascade(rel.cascade, "insert") || hasCascade(rel.cascade, "update"));
  }

  /**
   * Save one cascade-reachable child with amplification guards:
   * - tracked + readOnly           → never written
   * - tracked + clean              → skipped entirely (no SQL, no events)
   * - tracked + dirty / FK changed → one UPDATE with a preUpdate/postUpdate
   *   flush-event pair, @Version/@UpdateTimestamp instance sync, and a
   *   snapshot re-baseline so the dirty-tracked flush pass does not write the
   *   same instance again
   * - untracked                    → saved as before (cascade merge
   *   semantics), counted as an INSERT or UPDATE mirroring em.save's own
   *   generated-PK decision
   */
  private async saveCascadeChild(
    txEm: EntityManager,
    ChildEntity: ClazzType<any>,
    child: EntityInstance,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
    fk?: CascadeChildKey,
  ): Promise<"skipped" | "updated" | "inserted"> {
    // The child's own foreign keys, except the back-reference the cascade
    // assigns from the parent.
    this.flushHooks?.syncForeignKeys(ChildEntity, child, fk?.relation);
    const entry = this.idMap.getTrackedEntry(child);
    if (entry?.readOnly) return "skipped";
    const writes =
      !entry ||
      fk?.changed ||
      this.flushHooks?.awaitsForeignKey(child) ||
      this.idMap.diffTracked(entry) !== null;
    if (!writes) return "skipped";
    if (await this.saveReferencedRows(txEm, ChildEntity, child, visited, result, fk?.relation)) {
      this.flushHooks?.syncForeignKeys(ChildEntity, child, fk?.relation);
    }
    if (entry) {
      const diff = this.idMap.diffTracked(entry);
      if (!diff && !fk?.changed) return "skipped";
      const eventDiff = diff ?? fk!.diff;
      await this.flushHooks?.emitFlushEvent("preUpdate", ChildEntity, child, eventDiff);
      const data = this.idMap.extractColumnData(child, entry.columnNames);
      if (fk) fk.assign(data);
      const saved = await txEm.save(ChildEntity, data);
      if (saved) {
        for (const col of entry.columnNames) {
          const v = (saved as any)[col];
          if (v !== undefined) child[col] = v;
        }
      }
      this.flushHooks?.ensureVersionIncrement(ChildEntity, child, entry.snapshot);
      this.flushHooks?.ensureTimestamps(ChildEntity, child, false);
      this.idMap.rebaselineSnapshot(entry);
      result.updates++;
      await this.flushHooks?.emitFlushEvent("postUpdate", ChildEntity, child, eventDiff);
      return "updated";
    }

    const childInfo = this.idMap.getColumnInfo(ChildEntity);
    const hadFullPk =
      childInfo.pkColumns.length > 0 &&
      childInfo.pkColumns.every(
        (pk: string) => child[pk] !== undefined && child[pk] !== null,
      );
    const data: ColumnValueMap = {};
    for (const col of childInfo.columnNames) {
      if (child[col] !== undefined) data[col] = child[col];
    }
    if (fk) fk.assign(data);
    // em.save UPDATEs a present auto-increment key, and a caller-chosen key
    // whose row exists; it INSERTs everything else. Asked before the save,
    // which creates the row.
    const wasUpdate =
      hadFullPk &&
      (this.idMap.hasDatabaseGeneratedPk(ChildEntity) ||
        (await this.idMap.rowExistsForChosenKey(txEm, ChildEntity, child, childInfo.pkColumns)));
    const saved = await txEm.save(ChildEntity, data);
    if (saved) {
      for (const col of childInfo.columnNames) {
        const v = (saved as any)[col];
        if (v !== undefined) child[col] = v;
      }
    }
    if (wasUpdate) result.updates++;
    else {
      result.inserts++;
      this.recordCascadeInsert(ChildEntity, child);
    }
    return wasUpdate ? "updated" : "inserted";
  }

  /**
   * Process cascade insert/update for @OneToMany, @OneToOne, and @ManyToMany relations.
   *
   * @param isNewParent — true when `instance` was just INSERTed (persist path).
   *   A new parent's collections have no snapshot baseline (it was never
   *   tracked), so the collection-diff flush step never writes its M2M pivot
   *   rows. When set, this method links every M2M child here instead. Cascade
   *   recursion always sets it (cascaded children are freshly saved).
   */
  async processCascadeInsertUpdate(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
    isNewParent = false,
  ): Promise<void> {
    if (!this.options.cascade.persist) return;

    // @OneToMany cascade
    const oneToManyMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];

    for (const rel of oneToManyMeta) {
      if (!hasCascade(rel.cascade, "insert") && !hasCascade(rel.cascade, "update")) continue;

      // Loaded values only — a raw read here fired the lazy-collection getter,
      // issuing a hidden child SELECT in the middle of every parent flush.
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children) || children.length === 0) continue;

      const ChildEntity = rel.getRelatedEntity();
      const childKey = this.childKeyAssigner(instance, entityClass, ChildEntity, rel.mappedBy, rel.propertyKey);

      for (const child of children) {
        if (this.leaveToOwnWrite(child, rel.mappedBy, instance)) continue;
        // A TRACKED child is not skipped on `visited`: the dirty-tracked pass
        // may have written its columns already, but the key assigned below
        // moves it to this parent, which that pass did not know. The
        // clean/dirty gate in saveCascadeChild keeps a second visit free.
        const childTracked = this.idMap.getTrackedEntry(child) !== undefined;
        const seen = visited.has(child);
        if (seen && !childTracked) continue;
        visited.add(child);

        await this.saveCascadeChild(txEm, ChildEntity, child, visited, result, childKey(child));
        // Its own relations were cascaded on the first visit.
        if (seen) continue;

        // A tracked child's M2M pivot rows are managed by the collection-diff
        // step — recursing with isNewParent=true re-INSERTed them on every
        // parent flush (a PK conflict on a keyed pivot). Untracked children
        // keep the legacy new-parent backfill.
        await this.processCascadeInsertUpdate(
          txEm, ChildEntity, child, visited, result, !childTracked,
        );
      }
    }

    // @OneToOne cascade, inverse side. The target of an owning side was
    // saved before `instance` (see saveReferencedRows).
    for (const rel of this.savedCounterparts(entityClass)) {
      const related = readLoadedRelationValue(instance, rel.property);
      if (!related || Array.isArray(related)) continue;
      await this.saveCounterpart(txEm, instance, rel, related, visited, result);
    }

    // @ManyToMany cascade persist (owning side - has joinTable, no mappedBy)
    const manyToManyMeta: any[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];

    for (const rel of manyToManyMeta) {
      if (rel.mappedBy || !rel.joinTable) continue; // skip inverse side

      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children) || children.length === 0) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const relatedPkColumns = this.idMap.getColumnInfo(RelatedEntity).pkColumns;

      for (const child of children) {
        // Only cascade-persist NEW children (no PK)
        const hasPk = relatedPkColumns.every((pk: string) => {
          const v = child[pk];
          return v !== undefined && v !== null;
        });

        if (!hasPk && !visited.has(child) && !this.saving.has(child)) {
          visited.add(child);
          const childInfo = this.idMap.getColumnInfo(RelatedEntity);
          const childData: ColumnValueMap = {};
          for (const col of childInfo.columnNames) {
            if (child[col] !== undefined) childData[col] = child[col];
          }

          const saved = await txEm.save(RelatedEntity, childData);
          if (saved) {
            for (const col of childInfo.columnNames) {
              const v = (saved as any)[col];
              if (v !== undefined) child[col] = v;
            }
          }
          result.inserts++;
          this.recordCascadeInsert(RelatedEntity, child);
        }
      }

      // A NEW parent's collection has no snapshot baseline (it was never
      // tracked), so the collection-diff flush step never writes its pivot
      // rows. Link every child here — all of them are "added" relative to an
      // empty original set. Existing (tracked) parents are handled by
      // processManyToManyCollectionDiff instead, so skip them to avoid
      // double-inserting.
      if (isNewParent && this.options.manyToManySync && rel.joinTable) {
        const parentPk = this.idMap.getParentPkValue(instance, entityClass);
        if (parentPk != null && relatedPkColumns.length === 1) {
          for (const child of children) {
            const childPk = child[relatedPkColumns[0]];
            if (childPk == null) continue;
            await this.linkRows(txEm, entityClass, rel.propertyKey, parentPk, childPk);
            result.inserts++;
          }
        }
      }
    }
  }

  /**
   * Inserts the join-table row that links a parent to a child of a
   * `@ManyToMany`, through `attachRelation()`: under a tenant it refuses a
   * row the active tenant cannot see, as it does for a direct call. The
   * refusal names `flush()`, the call the application made.
   */
  private async linkRows(
    txEm: EntityManager,
    entity: ClazzType<any>,
    propertyKey: string,
    parentPk: any,
    childPk: any,
  ): Promise<void> {
    await runAtCallSite("flush()", () =>
      txEm.attachRelation(entity, parentPk, propertyKey as never, childPk, {
        ignoreExisting: false,
      }),
    );
  }

  /**
   * Process O2M collection diffs: cascade insert added items, orphan-remove removed items.
   */
  async processOneToManyCollectionDiff(
    txEm: EntityManager,
    parentEntry: TrackedEntry,
    diff: CollectionDiff,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
    reparented?: ReparentedChildren,
    onDeleted?: (entity: ClazzType<any>, criteria: ColumnValueMap) => void,
  ): Promise<void> {
    const { snapshot } = diff;

    // Added children - cascade insert if cascade includes insert
    if (this.options.cascade.persist && hasCascade(snapshot.cascade, "insert")) {
      const childKey =
        snapshot.mappedBy && diff.added.length > 0
          ? this.childKeyAssigner(
              parentEntry.instance,
              parentEntry.entity,
              snapshot.relatedEntity,
              snapshot.mappedBy,
              snapshot.propertyKey,
            )
          : undefined;
      const ChildEntity = snapshot.relatedEntity;
      for (const child of diff.added) {
        if (this.leaveToOwnWrite(child, snapshot.mappedBy, parentEntry.instance)) continue;
        // A TRACKED child must not be skipped on `visited`: the dirty-tracked
        // pass may already have written its column edits, but the FK assigned
        // below is NEW information (a reparent) that still needs its own
        // UPDATE — skipping used to silently leave the row on its old parent.
        // The clean/dirty gate in saveCascadeChild keeps this idempotent.
        const tracked = this.idMap.getTrackedEntry(child) !== undefined;
        if (!tracked) {
          if (visited.has(child)) continue;
          visited.add(child);
        }

        const outcome = await this.saveCascadeChild(txEm, ChildEntity, child, visited, result, childKey?.(child));
        // The flush reaches a tracked child's own relations through its
        // entry. An untracked one has none, so they are cascaded here.
        if (!tracked) {
          await this.processCascadeInsertUpdate(
            txEm, ChildEntity, child, visited, result, outcome === "inserted",
          );
        }
      }
    }

    // Removed children - orphan removal if enabled
    if (this.options.orphanRemoval) {
      const ChildEntity = snapshot.relatedEntity;
      const childInfo = this.idMap.getColumnInfo(ChildEntity);
      const reparentedPks = reparented?.pks.get(ChildEntity.name);
      for (const child of diff.removed) {
        // A child re-added to another tracked parent was reparented, not
        // orphaned — deleting it would destroy a row that still has an owner.
        if (reparented?.instances.has(child)) continue;

        const criteria: ColumnValueMap = {};
        for (const pk of childInfo.pkColumns) {
          const v = child[pk];
          if (v !== undefined && v !== null) criteria[pk] = v;
        }
        if (Object.keys(criteria).length === 0) continue;

        // Same row moved as a fresh instance (reloaded) — match by PK too.
        if (
          reparentedPks &&
          childInfo.pkColumns.length === 1 &&
          reparentedPks.has(criteria[childInfo.pkColumns[0]])
        ) {
          continue;
        }

        await txEm.delete(ChildEntity, criteria);
        result.deletes++;
        // The orphan's row is gone: a tracked orphan must leave the
        // identity map too, or a PK findOne serves the deleted row.
        onDeleted?.(ChildEntity, criteria);
      }
    }
  }

  /**
   * Process M2M collection diffs: insert/delete pivot table rows.
   */
  async processManyToManyCollectionDiff(
    txEm: EntityManager,
    parentEntry: TrackedEntry,
    diff: CollectionDiff,
    result: BufferFlushResult,
  ): Promise<void> {
    if (!this.options.manyToManySync) return;

    const { snapshot } = diff;
    if (!snapshot.joinTable) return;

    const parentPk = this.idMap.getParentPkValue(parentEntry.instance, parentEntry.entity);
    const childPkColumns = this.idMap.getColumnInfo(snapshot.relatedEntity).pkColumns;

    // Added items -> INSERT into pivot table
    for (const child of diff.added) {
      const childPk = childPkColumns.length === 1 ? child[childPkColumns[0]] : null;
      if (childPk == null) continue;
      await this.linkRows(txEm, parentEntry.entity, snapshot.propertyKey, parentPk, childPk);
      result.inserts++;
    }

    // Removed items -> DELETE from pivot table
    for (const child of diff.removed) {
      const childPk = childPkColumns.length === 1 ? child[childPkColumns[0]] : null;
      if (childPk == null) continue;
      // A row the active tenant cannot see is left alone, as detachRelation() does.
      const { affected } = await txEm.detachRelation(
        parentEntry.entity,
        parentPk,
        snapshot.propertyKey as never,
        childPk,
      );
      result.deletes += affected;
    }
  }

  /**
   * The key `preview()` states for the children of a `@OneToMany` of
   * `instance`, by child property; empty while the parent has none.
   */
  previewChildKey(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
  ): ColumnValueMap {
    const key: ColumnValueMap = {};
    const fields = this.keyFieldsOf(ChildEntity, mappedBy);
    for (const field of fields) {
      const value = this.idMap.referencedKeyOf(instance, field);
      if (value !== undefined && value !== null) key[field.property] = value;
    }
    if (fields.length === 0) {
      const parentPk = this.idMap.oneToManyParentKey(instance, entityClass, ChildEntity, mappedBy);
      if (parentPk != null) assignFkValue(key, resolveFkWriteKeys(mappedBy, ChildEntity), parentPk);
    }
    return key;
  }

  /**
   * The rows {@link saveReferencedRows} writes ahead of `instance`, for
   * `preview()`. A tracked one is listed with the updates when it is dirty.
   */
  previewReferencedRows(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    visited: Set<EntityInstance>,
    entries: BufferPreviewEntry[],
    queued: ReadonlySet<EntityInstance>,
  ): void {
    if (!this.options.cascade.persist) return;
    for (const rel of this.cascadingTargets(entityClass)) {
      const related = readLoadedRelationValue(instance, rel.propertyKey);
      if (!related || Array.isArray(related)) continue;
      if (visited.has(related) || queued.has(related) || this.idMap.getTrackedEntry(related)) continue;
      this.previewSave(rel.getRelatedEntity(), related, {}, visited, entries, queued);
    }
  }

  /**
   * Lists the save of a row a cascade reaches, given `key` by its parent,
   * between the rows it references and the rows that reference it. What
   * references a tracked row is listed for its own entry.
   */
  previewSave(
    entityClass: ClazzType<any>,
    row: EntityInstance,
    key: ColumnValueMap,
    visited: Set<EntityInstance>,
    entries: BufferPreviewEntry[],
    queued: ReadonlySet<EntityInstance>,
  ): void {
    visited.add(row);
    this.previewReferencedRows(entityClass, row, visited, entries, queued);
    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);
    const data: ColumnValueMap = {};
    for (const col of columnNames) {
      if (row[col] !== undefined) data[col] = row[col];
    }
    Object.assign(data, key);
    entries.push(buildSavePreviewEntry(entityClass.name, data, pkColumns));
    if (this.idMap.getTrackedEntry(row)) return;
    this.collectCascadePreviewInserts(entityClass, row, visited, entries, queued);
  }

  /** The key `preview()` states for the counterpart of `instance` through `rel`. */
  previewCounterpartKey(instance: EntityInstance, rel: CounterpartRelation): ColumnValueMap {
    const key: ColumnValueMap = {};
    for (const field of this.keyFieldsOf(rel.relatedEntity, rel.relation)) {
      const value = this.idMap.referencedKeyOf(instance, field);
      if (value !== undefined && value !== null) key[field.property] = value;
    }
    return key;
  }

  /**
   * Enumerate — WITHOUT touching the database or mutating any instance — the
   * cascade-persist operations {@link processCascadeInsertUpdate} will execute
   * for a newly persisted instance: O2M children and the row on the inverse
   * side of an O2O (FK included when the parent PK is already known), new
   * (PK-less) M2M children, and M2M pivot rows. Mirrors that method's
   * traversal and gating; used by `WriteBuffer.preview()`.
   *
   * DB-generated PKs are unknown before the flush, so FK / pivot values
   * derived from them are omitted from the entry data (the operations are
   * still listed).
   */
  collectCascadePreviewInserts(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    visited: Set<EntityInstance>,
    entries: BufferPreviewEntry[],
    queued: ReadonlySet<EntityInstance>,
  ): void {
    if (!this.options.cascade.persist) return;

    // @OneToMany cascade
    const oneToManyMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of oneToManyMeta) {
      if (!hasCascade(rel.cascade, "insert") && !hasCascade(rel.cascade, "update")) continue;
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children) || children.length === 0) continue;

      const ChildEntity = rel.getRelatedEntity();
      const key = this.previewChildKey(instance, entityClass, ChildEntity, rel.mappedBy);

      for (const child of children) {
        // A queued child is listed where the persist step inserts it.
        if (visited.has(child) || queued.has(child)) continue;
        this.previewSave(ChildEntity, child, key, visited, entries, queued);
      }
    }

    // @OneToOne cascade, inverse side
    for (const rel of this.savedCounterparts(entityClass)) {
      const related = readLoadedRelationValue(instance, rel.property);
      if (!related || Array.isArray(related) || visited.has(related) || queued.has(related)) continue;
      const key = this.previewCounterpartKey(instance, rel);
      this.previewSave(rel.relatedEntity, related, key, visited, entries, queued);
    }

    // @ManyToMany cascade persist + pivot rows (owning side)
    const manyToManyMeta: any[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of manyToManyMeta) {
      if (rel.mappedBy || !rel.joinTable) continue;
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children) || children.length === 0) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const relatedInfo = this.idMap.getColumnInfo(RelatedEntity);
      const relatedPkColumns = relatedInfo.pkColumns;
      const parentPk = this.idMap.getParentPkValue(instance, entityClass);

      for (const child of children) {
        const hasPk = relatedPkColumns.every((pk: string) => {
          const v = child[pk];
          return v !== undefined && v !== null;
        });
        if (!hasPk && !visited.has(child)) {
          visited.add(child);
          const childData: ColumnValueMap = {};
          for (const col of relatedInfo.columnNames) {
            if (child[col] !== undefined) childData[col] = child[col];
          }
          entries.push({ action: "insert", entity: RelatedEntity.name, data: childData });
        }
      }

      // Every child of a NEW parent gets a pivot row on flush (all have PKs
      // by then — cascade persist just assigned them). List one pivot INSERT
      // per child, carrying whichever PK values are already known.
      if (this.options.manyToManySync && relatedPkColumns.length === 1) {
        for (const child of children) {
          const data: ColumnValueMap = {};
          if (parentPk != null) data[rel.joinTable.joinColumn] = parentPk;
          const childPk = child[relatedPkColumns[0]];
          if (childPk != null) data[rel.joinTable.inverseJoinColumn] = childPk;
          entries.push({ action: "insert", entity: rel.joinTable.name, data });
        }
      }
    }
  }

  /**
   * Collect cascade delete entries by walking O2M and O2O relations
   * that have cascade: "delete" or cascade: true.
   *
   * Only swallows "not a registered entity" / "table not found" errors;
   * re-throws all others.
   */
  async collectCascadeDeletes(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    criteria: ColumnValueMap,
    out: DeleteEntry[],
    visited: Set<string>,
  ): Promise<void> {
    const key = `${entityClass.name}:${JSON.stringify(criteria)}`;
    if (visited.has(key)) return;
    visited.add(key);

    // O2M cascade delete
    const o2mMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];

    for (const rel of o2mMeta) {
      if (!hasCascade(rel.cascade, "delete")) continue;

      const ChildEntity = rel.getRelatedEntity();
      // A key over several columns: the children of each parent the
      // criteria match, by every column of its key.
      const parts = this.idMap.oneToManyKeyParts(entityClass, ChildEntity, rel.mappedBy);
      if (parts) {
        for (const childCriteria of await this.compositeChildCriteria(txEm, entityClass, parts, criteria)) {
          await this.collectChildDeletes(txEm, ChildEntity, childCriteria, out, visited);
        }
        continue;
      }
      // The child criteria name the FK by the property the child instances
      // hold it under, so the same criteria both delete the rows and match
      // the tracked children to evict (a hydrated child keeps an
      // @RelationColumn key under `${relation}Id`, not the column name).
      const fkColumn =
        this.idMap.foreignKeyFields(ChildEntity).find((f) => f.relation === rel.mappedBy)
          ?.property ?? resolveFkColumn(rel, ChildEntity);
      const { pkColumns: parentPks } = this.idMap.getColumnInfo(entityClass);
      if (parentPks.length === 0) continue;

      // The child FK references a single parent column: the one the inverse
      // @ManyToOne references (`references` / @RelationColumn
      // `referencedColumn`), else the parent's FIRST PK column (mirroring
      // core CascadeHandler.cascadeDeleteOneToMany). A composite-PK parent
      // cascades through that referenced column — it was previously skipped
      // outright (`parentPks.length === 1` gate), leaving child rows and
      // stale identity-map entries behind.
      const referencedCol =
        this.idMap.oneToManyReferencedProperty(entityClass, ChildEntity, rel.mappedBy) ??
        parentPks[0];

      // Build child criteria from the referenced parent column value. A
      // delete by key does not state a referenced non-key column, so it is
      // read from the parent rows.
      const childCriteria: ColumnValueMap = {};
      if (criteria[referencedCol] != null) {
        childCriteria[fkColumn] = criteria[referencedCol];
      } else if (!parentPks.includes(referencedCol)) {
        const parents = await txEm.find(entityClass, {
          where: criteria as any,
          withDeleted: true,
        } as any);
        const keys = [
          ...new Set(
            (parents as any[])
              .map((p) => p[referencedCol])
              .filter((v) => v !== undefined && v !== null),
          ),
        ];
        if (keys.length > 0) childCriteria[fkColumn] = keys.length === 1 ? keys[0] : keys;
      }

      if (Object.keys(childCriteria).length > 0 && childCriteria[fkColumn] != null) {
        await this.collectChildDeletes(txEm, ChildEntity, childCriteria, out, visited);
      }
    }

    // O2O cascade delete (owning side - has joinColumn)
    const o2oMeta: any[] =
      Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];

    for (const rel of o2oMeta) {
      if (!hasCascade(rel.option?.cascade, "delete")) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const relatedPkCols = this.idMap.getColumnInfo(RelatedEntity).pkColumns;

      // If we have the FK value, build criteria for the related entity
      if (rel.joinColumn && criteria[rel.joinColumn] != null) {
        const relCriteria: ColumnValueMap = {};
        if (relatedPkCols.length === 1) {
          relCriteria[relatedPkCols[0]] = criteria[rel.joinColumn];
        }
        if (Object.keys(relCriteria).length > 0) {
          await this.collectCascadeDeletes(txEm, RelatedEntity, relCriteria, out, visited);
          out.push({ entity: RelatedEntity, criteria: relCriteria });
        }
      }
    }
  }

  /**
   * The classes whose rows `delete()` may have removed on its own, besides
   * the ones the flush named. `deleted` maps each class the flush deleted
   * rows of to whether it named the rows of the `@OneToMany` children too.
   */
  classesDeletedByCascade(deleted: Iterable<[ClazzType<any>, boolean]>): Set<ClazzType<any>> {
    const gone = new Set<ClazzType<any>>();
    const seen = new Map<ClazzType<any>, Set<boolean>>();
    const open = [...deleted];
    for (let next = open.pop(); next; next = open.pop()) {
      const [entityClass, childrenNamed] = next;
      const states = seen.get(entityClass) ?? new Set<boolean>();
      if (states.has(childrenNamed)) continue;
      seen.set(entityClass, states.add(childrenNamed));
      const oneToMany: OneToManyMetadata<any>[] =
        Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
      for (const rel of oneToMany) {
        if (!hasCascade(rel.cascade, "delete")) continue;
        const child = rel.getRelatedEntity();
        if (!childrenNamed) gone.add(child);
        open.push([child, childrenNamed]);
      }
      const oneToOne: any[] = Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];
      for (const rel of oneToOne) {
        if (!hasCascade(rel.option?.cascade, "delete")) continue;
        const related = rel.getRelatedEntity();
        gone.add(related);
        open.push([related, false]);
      }
    }
    return gone;
  }

  /**
   * The children `childCriteria` matches, deleted after their own cascaded
   * children: each child is recursed into first, then the criteria join
   * `out`.
   */
  private async collectChildDeletes(
    txEm: EntityManager,
    ChildEntity: ClazzType<any>,
    childCriteria: ColumnValueMap,
    out: DeleteEntry[],
    visited: Set<string>,
  ): Promise<void> {
    const childPkCols = this.idMap.getColumnInfo(ChildEntity).pkColumns;
    try {
      const children = await txEm.find(ChildEntity, { where: childCriteria as any });
      for (const child of children) {
        const grandChildCriteria: ColumnValueMap = {};
        for (const pk of childPkCols) grandChildCriteria[pk] = (child as any)[pk];
        await this.collectCascadeDeletes(txEm, ChildEntity, grandChildCriteria, out, visited);
      }
    } catch (err) {
      // Only swallow "entity not registered" — re-throw others. (The old
      // message regex also aimed at driver "table not found" errors, but
      // no MySQL/PostgreSQL/SQLite driver message actually matched it.)
      if (
        err instanceof OrmError &&
        err.code === OrmErrorCode.ENTITY_METADATA_NOT_FOUND
      ) {
        // skip recursive cascade for unregistered entities
      } else {
        throw err;
      }
    }

    out.push({ entity: ChildEntity, criteria: childCriteria });
  }

  /**
   * The criteria of the children that hold the key over several columns of
   * each parent `criteria` matches: one per distinct key, every column
   * named. A delete by key states the whole key; any other criteria are
   * matched against the parent rows.
   */
  private async compositeChildCriteria(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    parts: ReadonlyArray<{ childProperty: string; parentProperty: string }>,
    criteria: ColumnValueMap,
  ): Promise<ColumnValueMap[]> {
    const stated = this.idMap.oneToManyCompositeKey(criteria, parts);
    if (stated) return [stated];
    const parents = await txEm.find(entityClass, { where: criteria as any, withDeleted: true } as any);
    const keys = new Map<string, ColumnValueMap>();
    for (const parent of parents as EntityInstance[]) {
      const key = this.idMap.oneToManyCompositeKey(parent, parts);
      const id = key && compositeKeyOf(Object.values(key));
      if (id !== undefined && !keys.has(id)) keys.set(id, key!);
    }
    return [...keys.values()];
  }

  /**
   * Invoke `cb` for every related instance reachable through LOADED relation
   * values — the same relations the cascade write paths mutate (O2M, O2O,
   * M2M owning side). Unlike {@link propagateToRelations}, unloaded lazy
   * proxies and in-flight loads are skipped and never triggered, so this is
   * safe to run outside a query context. Used to widen the pre-flush rollback
   * snapshot to cascade-reachable children.
   */
  forEachLoadedRelated(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    cb: (child: EntityInstance) => void,
  ): void {
    const o2mMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of o2mMeta) {
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children)) continue;
      for (const child of children) {
        if (child !== null && typeof child === "object") cb(child);
      }
    }

    const o2oMeta: any[] =
      Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];
    for (const rel of o2oMeta) {
      const related = readLoadedRelationValue(instance, rel.propertyKey);
      if (related !== undefined && !Array.isArray(related)) cb(related);
    }

    const m2mMeta: any[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of m2mMeta) {
      if (rel.mappedBy || !rel.joinTable) continue;
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children)) continue;
      for (const child of children) {
        if (child !== null && typeof child === "object") cb(child);
      }
    }
  }

  /**
   * Propagate an operation to all LOADED related entities (O2M, O2O, M2M
   * owning side). Used for cascade detach/merge/refresh. Unloaded lazy
   * proxies are skipped, never fired — a detach() used to issue one hidden
   * SELECT per unloaded relation just to walk it; an unloaded relation has
   * nothing tracked to propagate to anyway.
   */
  propagateToRelations(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    callback: (child: EntityInstance) => void,
  ): void {
    // O2M
    const o2mMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of o2mMeta) {
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (Array.isArray(children)) {
        for (const child of children) callback(child);
      }
    }

    // O2O
    const o2oMeta: any[] =
      Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];
    for (const rel of o2oMeta) {
      const related = readLoadedRelationValue(instance, rel.propertyKey);
      if (related) callback(related);
    }

    // M2M owning side
    const m2mMeta: any[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of m2mMeta) {
      if (rel.mappedBy || !rel.joinTable) continue;
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (Array.isArray(children)) {
        for (const child of children) callback(child);
      }
    }
  }

  /**
   * Get tracked related entities for cascade refresh.
   * Only returns entities that are already tracked in the given trackedEntries map.
   */
  getTrackedRelatedEntities(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): EntityInstance[] {
    const related: EntityInstance[] = [];

    this.propagateToRelations(instance, entityClass, (child) => {
      if (trackedEntries.has(child)) {
        related.push(child);
      }
    });

    return related;
  }
}
