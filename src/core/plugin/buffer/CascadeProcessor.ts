/* eslint-disable @typescript-eslint/no-explicit-any */
import { byRowClass, columnsOf, isOtherProperty } from "../../relationKeys";
import { rowClassOf } from "../../rowClass";
import { ClazzType } from "../../../utils";
import { ONE_TO_MANY_TOKEN, OneToManyMetadata } from "../../../decorators/OneToMany";
import { ONE_TO_ONE_TOKEN } from "../../../decorators/OneToOne";
import { MANY_TO_MANY_TOKEN, JoinTableOption, ManyToManyMetadata } from "../../../decorators/ManyToMany";
import { MANY_TO_ONE_TOKEN } from "../../../decorators/ManyToOne";
import { hasCascade } from "../../../types/CascadeType";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import { InvalidQueryError } from "../../../errors/InvalidQueryError";
import { PluginContext } from "../PluginContext";
import { runAtCallSite } from "../../entity-manager/call-site";
import { onOwnTable } from "../../entity-manager/own-table";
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
  joinTableOf,
  resolveFkColumn,
  resolveFkWriteKeys,
  foreignKeyValues,
  readLoadedRelationValue,
} from "./CollectionTracker";
import {
  IdentityMapManager,
  EntityInstance,
  ColumnValueMap,
  ForeignKeyField,
  OneToManyKeyPart,
} from "./IdentityMapManager";
import type { EntityManager } from "../../EntityManager";
import { MetadataContext } from "../../../metadata/MetadataContext";
import { inTenantOf, type InTenant, type TenantContext } from "./TenantContext";
import type { FlushEventType } from "./BufferPreview";
import { holdsSameKey } from "./BufferStrategy";
import { compositeKeyOf, renderCriteria, renderKeyValue } from "../../entity-manager/CompositeKey";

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
    saved?: EntityInstance | null,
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
 * by instance and by row (see {@link IdentityMapManager.rowKeyOf}), for one
 * that was read again as another instance. Used to spare
 * reparented children from orphan removal — a child moved from parent A to
 * parent B appears in A.removed AND B.added, and must not be deleted.
 */
export interface ReparentedChildren {
  instances: Set<EntityInstance>;
  keys: Set<string | undefined>;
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
 * Which join-table rows a flush writes for the `@ManyToMany` collections of
 * a row it saved: none for a tracked row, whose collections are compared
 * with their baselines instead; all for a row it inserted; the missing ones
 * for a row that was already there, as `save()` does.
 */
type LinkMode = "none" | "all" | "missing";

/** A `@ManyToMany` collection, on either side of the relation. */
interface LinkedCollection {
  propertyKey: string;
  /** The join table, as this side sees it. */
  joinTable: JoinTableOption;
  relatedEntity: ClazzType<any>;
}

/** The rows to link to `instance` once every row of the flush is inserted. */
interface PendingLinks extends InTenant {
  entity: ClazzType<any>;
  instance: EntityInstance;
  collection: LinkedCollection;
  /** The rows, or their bare keys. */
  rows: any[];
  /** Whether some of the links may be there already. */
  ignoreExisting: boolean;
}

/** What one `preview()` has listed so far. */
export interface PreviewRun {
  visited: Set<EntityInstance>;
  /** The instances `persist()` queued. */
  queued: ReadonlySet<EntityInstance>;
  entries: BufferPreviewEntry[];
  /** The join-table INSERTs, which a flush writes after every other insert. */
  links: BufferPreviewEntry[];
  /** The links listed so far, by {@link linkIdentity}: both sides may name one. */
  linked: Set<string>;
  unlinked: Set<string>;
  /** A number for each row without a key, to name its links by. */
  keyless: Map<EntityInstance, number>;
}

/** Whether a criteria value is an operator form such as `{ gt: 1 }` and no key. */
function isOperatorObject(value: unknown): boolean {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/** Whether a criteria value names one key. */
function isKeyValue(value: unknown): boolean {
  return !Array.isArray(value) && !isOperatorObject(value);
}

/** A key, or each key of a list, through `convert`. */
function convertKeys(keys: unknown, convert: ((value: unknown) => unknown) | undefined): unknown {
  if (!convert) return keys;
  return Array.isArray(keys) ? keys.map(convert) : convert(keys);
}

/**
 * What tells a row of `joinTable` apart from the others, given the rendered
 * key of the side that `joinTable` describes and that of the related row.
 * It is the same from either side of the relation.
 */
function linkIdentity(joinTable: JoinTableOption, key: string, relatedKey: string): string {
  const columns = [
    [joinTable.joinColumn, key],
    [joinTable.inverseJoinColumn, relatedKey],
  ].sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([joinTable.name, columns]);
}

/** The link mode for a row a cascade has just saved. */
function linksAfter(tracked: boolean, outcome: "skipped" | "updated" | "inserted"): LinkMode {
  if (tracked) return "none";
  return outcome === "inserted" ? "all" : "missing";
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

  /** Entity instances the running flush inserted through a cascade, each with the tenant context of its row. */
  private insertedThisFlush = new Map<EntityInstance, TenantContext>();

  /** The instances `persist()` queued, which the running flush inserts itself. */
  private queued: ReadonlySet<EntityInstance> = new Set();

  /** The instances whose referenced rows are being saved, ahead of their own write. */
  private saving = new Set<EntityInstance>();

  /** The links the running flush owes, by parent and relation. */
  private pendingLinks = new Map<EntityInstance, Map<string, PendingLinks>>();

  /** Untracked rows of a `@ManyToMany` the running flush found in the database. */
  private existingRows = new Set<EntityInstance>();

  /** Starts a flush of the `queued` instances, with no cascade insert recorded. */
  beginFlush(queued: Iterable<EntityInstance>): void {
    this.insertedThisFlush = new Map();
    this.saving = new Set();
    this.pendingLinks = new Map();
    this.existingRows = new Set();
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
        const relatedEntity = rel.getRelatedEntity();
        for (const child of children) {
          if (!queued.has(child)) continue;
          const childEntity = rowClassOf(relatedEntity, child);
          if (this.keyFieldsOf(childEntity, rel.mappedBy).length === 0) continue;
          yield { child, childEntity, relation: rel.mappedBy, parent: instance };
        }
      }
      for (const rel of this.savedCounterparts(entity)) {
        const child = readLoadedRelationValue(instance, rel.property);
        if (queued.has(child)) {
          const childEntity = rowClassOf(rel.relatedEntity, child);
          yield { child, childEntity, relation: rel.relation, parent: instance };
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
   * insert order, each with the tenant context it was inserted in. The
   * buffer tracks them once that flush commits.
   */
  cascadeInserted(): ReadonlyMap<EntityInstance, TenantContext> {
    return this.insertedThisFlush;
  }

  private recordCascadeInsert(entityClass: ClazzType<any>, child: EntityInstance): void {
    // A plain object pushed into a collection is saved but has no entity
    // class to be tracked by.
    if (!(child instanceof entityClass)) return;
    this.insertedThisFlush.set(child, MetadataContext.capture());
    this.idMap.noteWritten(child);
  }

  /**
   * Writes a key over several columns onto `child` (see
   * `oneToManyCompositeKey`), reporting whether any of its properties
   * changed. Read through own descriptors, so no getter fires.
   */
  private assignKeyDetectingChange(child: EntityInstance, key: ColumnValueMap): boolean {
    let changed = false;
    for (const [property, value] of Object.entries(key)) {
      if (holdsSameKey(readOwnDataValue(child, property), value)) continue;
      changed = true;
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
    const keyFor = (property: string) => this.idMap.carriedKey(ChildEntity, property, parentPk);
    const key = parts
      ? this.idMap.requireOneToManyCompositeKey(instance, entityClass, parts, relation)
      : field && { [field.property]: keyFor(field.property) };
    if (key) return (child) => this.giveKey(child, ChildEntity, mappedBy, instance, key);
    // A foreign key held in the relation property itself.
    const keys = resolveFkWriteKeys(mappedBy, ChildEntity);
    const values = foreignKeyValues(keys, keyFor);
    // The relation property is written without being read: a read fires the
    // lazy-load getter, a hidden query mid-flush, and returns a Promise that
    // would always compare as changed. save() reads the key from the others.
    const relationKey = values[keys.fkColumn];
    const read = Object.fromEntries(
      Object.entries(values).filter(
        ([property]) => property !== mappedBy && (property === keys.shadowKey || property === keys.fkPropertyKey),
      ),
    );
    return (child) => {
      const changed = this.assignKeyDetectingChange(child, read);
      child[keys.fkColumn] = relationKey;
      return {
        changed,
        assign: (target) => Object.assign(target, values),
        diff: { [keys.fkColumn]: relationKey },
        relation: mappedBy,
      };
    };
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

      const RelatedEntity = rowClassOf(rel.getRelatedEntity(), related);
      const tracked = this.idMap.getTrackedEntry(related) !== undefined;
      this.saving.add(instance);
      try {
        const outcome = await this.saveCascadeChild(txEm, RelatedEntity, related, visited, result);
        await this.processCascadeInsertUpdate(
          txEm, RelatedEntity, related, visited, result, linksAfter(tracked, outcome),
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
    const { relation } = rel;
    const RelatedEntity = rowClassOf(rel.relatedEntity, related);
    const tracked = this.idMap.getTrackedEntry(related) !== undefined;
    const held = this.idMap.heldBefore(related, instance, rel.property);
    if (held && this.idMap.isRowGone(related)) return;
    const kept = held && this.idMap.lastEntryOf(related) !== undefined;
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
    const outcome = await this.saveCascadeChild(txEm, RelatedEntity, related, visited, result, childKey);
    if (seen) return;
    await this.processCascadeInsertUpdate(
      txEm, RelatedEntity, related, visited, result, linksAfter(tracked, outcome),
    );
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
   * - released by the buffer      → as tracked: its values are old, so only
   *   what changed since is written (see IdentityMapManager.release)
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
    // A shared parent is written in no tenant of its own; the child may be a tenant's.
    const context = this.idMap.getTrackedEntry(child)?.context ?? null;
    return inTenantOf({ context }, () => this.writeCascadeChild(txEm, ChildEntity, child, visited, result, fk));
  }

  private async writeCascadeChild(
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
    const entry = this.idMap.lastEntryOf(child);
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
      const data = this.idMap.extractChangedData(ChildEntity, child, entry.columnNames, entry.snapshot);
      if (fk) fk.assign(data);
      this.idMap.assertKeepsKey(entry, child);
      const saved = await txEm.save(ChildEntity, data);
      this.idMap.copySaved(child, saved, entry.columnNames);
      this.flushHooks?.ensureVersionIncrement(ChildEntity, child, entry.snapshot);
      this.flushHooks?.ensureTimestamps(ChildEntity, child, false, saved);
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
    this.idMap.copySaved(child, await txEm.save(ChildEntity, data), childInfo.columnNames);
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
   * @param links — which join-table rows the M2M collections of `instance`
   *   are owed. An untracked instance has no baseline to compare them with,
   *   so the collection-diff step never links its children.
   */
  async processCascadeInsertUpdate(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
    links: LinkMode = "none",
  ): Promise<void> {
    const collections = this.linkedCollections(entityClass, instance);
    if (links !== "none") {
      for (const { rows, ...collection } of collections) {
        this.deferLinks(entityClass, instance, collection, rows, links === "missing");
      }
    }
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

      const RelatedEntity = rel.getRelatedEntity();
      const childKeyOf = byRowClass(RelatedEntity, (rowClass) =>
        this.childKeyAssigner(instance, entityClass, rowClass, rel.mappedBy, rel.propertyKey),
      );

      for (const child of children) {
        // A collection loaded before its row was deleted still shows it.
        const kept = this.idMap.heldBefore(child, instance, rel.propertyKey);
        if (kept && this.idMap.isRowGone(child)) continue;
        // One pointed elsewhere since keeps that key, although the collection
        // still holds it: only adding a child to a collection moves it there.
        const keepsKey = this.idMap.placeOf(child, instance, rel.propertyKey, rel.mappedBy) !== "here";
        if (keepsKey ? this.saving.has(child) : this.leaveToOwnWrite(child, rel.mappedBy, instance)) continue;
        // A TRACKED child is not skipped on `visited`: the dirty-tracked pass
        // may have written its columns already, but the key assigned below
        // moves it to this parent, which that pass did not know. The
        // clean/dirty gate in saveCascadeChild keeps a second visit free.
        const childTracked = this.idMap.getTrackedEntry(child) !== undefined;
        const seen = visited.has(child);
        if (seen && !childTracked) continue;
        visited.add(child);

        const ChildEntity = rowClassOf(RelatedEntity, child);
        const outcome = await this.saveCascadeChild(
          txEm, ChildEntity, child, visited, result, keepsKey ? undefined : childKeyOf(child)(child),
        );
        // Its own relations were cascaded on the first visit.
        if (seen) continue;

        await this.processCascadeInsertUpdate(
          txEm, ChildEntity, child, visited, result, linksAfter(childTracked, outcome),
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

    // @ManyToMany cascade
    for (const { relatedEntity, rows } of collections) {
      await this.insertNewRows(txEm, relatedEntity, rows, visited, result);
    }
  }

  /** The loaded `@ManyToMany` collections of `instance`, on either side of the relation. */
  private linkedCollections(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
  ): Array<LinkedCollection & { rows: any[] }> {
    const relations: ManyToManyMetadata<any>[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];
    const collections: Array<LinkedCollection & { rows: any[] }> = [];
    for (const rel of relations) {
      const rows = readLoadedRelationValue(instance, rel.propertyKey);
      const joinTable = Array.isArray(rows) ? joinTableOf(rel) : undefined;
      if (!joinTable) continue;
      collections.push({ propertyKey: rel.propertyKey, joinTable, relatedEntity: rel.getRelatedEntity(), rows });
    }
    return collections;
  }

  /**
   * Whether a collection of `relatedEntity` shows the links of `joinTable`
   * too. A link may then be there already although a collection of this side
   * was loaded without it: it was written from the other side.
   */
  private isLinkedFromBothSides({ relatedEntity, joinTable }: LinkedCollection): boolean {
    const relations: ManyToManyMetadata<any>[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, relatedEntity) ?? [];
    return relations.some((rel) => {
      const other = joinTableOf(rel);
      return other?.name === joinTable.name && other.joinColumn === joinTable.inverseJoinColumn;
    });
  }

  /**
   * Inserts the new rows a `@ManyToMany` collection holds, and cascades
   * their own relations. A row that exists is only linked, and one that
   * `persist()` queued is left to the persist step.
   */
  private async insertNewRows(
    txEm: EntityManager,
    relatedEntity: ClazzType<any>,
    rows: readonly any[],
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue; // a bare key
      if (visited.has(row) || this.queued.has(row) || this.saving.has(row)) continue;
      if (this.existingRows.has(row) || this.idMap.getTrackedEntry(row)) continue;
      const RelatedEntity = rowClassOf(relatedEntity, row);
      if (await this.rowExists(txEm, RelatedEntity, row)) {
        this.existingRows.add(row);
        continue;
      }
      visited.add(row);
      await this.saveCascadeChild(txEm, RelatedEntity, row, visited, result);
      await this.processCascadeInsertUpdate(txEm, RelatedEntity, row, visited, result, "all");
    }
  }

  /**
   * Whether the row of an untracked instance is there. A key the database
   * generates says so by itself; one the application chooses is looked up.
   */
  private async rowExists(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    row: EntityInstance,
  ): Promise<boolean> {
    const { pkColumns } = this.idMap.getColumnInfo(entityClass);
    if (!pkColumns.every((pk) => row[pk] !== undefined && row[pk] !== null)) return false;
    return (
      this.idMap.hasDatabaseGeneratedPk(entityClass) ||
      this.idMap.rowExistsForChosenKey(txEm, entityClass, row, pkColumns)
    );
  }

  /**
   * Notes the links `instance` is owed. A row of the collection may still be
   * waiting for its INSERT, so they are written by {@link writePendingLinks}.
   */
  private deferLinks(
    entity: ClazzType<any>,
    instance: EntityInstance,
    collection: LinkedCollection,
    rows: readonly any[],
    ignoreExisting: boolean,
  ): void {
    if (!this.options.manyToManySync || rows.length === 0) return;
    const owed = this.pendingLinks.get(instance) ?? new Map<string, PendingLinks>();
    this.pendingLinks.set(instance, owed);
    if (owed.has(collection.propertyKey)) return;
    owed.set(collection.propertyKey, {
      entity, instance, collection, rows: [...rows], ignoreExisting, context: MetadataContext.capture(),
    });
  }

  /**
   * Writes the links the flush owes, each once although both of its sides
   * may state it, except those of a row that `isGone`. Every insert has run,
   * so a row still without a key is one the flush does not write: it is
   * refused, as a relation set to such a row is.
   */
  async writePendingLinks(
    txEm: EntityManager,
    result: BufferFlushResult,
    isGone: (instance: EntityInstance) => boolean,
  ): Promise<void> {
    const written = new Set<string>();
    for (const [parent, owed] of this.pendingLinks) {
      if (isGone(parent)) continue;
      for (const { entity, instance, collection, rows, ignoreExisting, context } of owed.values()) {
        const { propertyKey, joinTable, relatedEntity } = collection;
        const parentPk = this.idMap.storedPkValue(instance, entity);
        if (parentPk == null) continue;
        // The same two keys name another link in the join table of another tenant.
        const schema = inTenantOf({ context }, () => this.idMap.tenantSchemaOf(entity)) ?? "";
        const kept = rows.filter((row) => !isGone(row));
        if (kept.some((row) => this.isUnsaved(row, relatedEntity))) {
          const related = relatedEntity.name;
          throw new InvalidQueryError(
            `${entity.name}.${propertyKey} holds a ${related} that this flush does not write ` +
              `(it has no key), so it cannot be linked; the flush was rolled back.`,
            `persist() the ${related} in the same buffer, or save it first.`,
          );
        }
        for (const [rendered, key] of this.linkKeys(kept, relatedEntity)) {
          const link = `${schema}|${linkIdentity(joinTable, renderKeyValue(parentPk), rendered)}`;
          if (written.has(link)) continue;
          written.add(link);
          // Under a tenant attachRelation() refuses a row the active tenant
          // cannot see, as it does for a direct call. The refusal names
          // flush(), the call the application made.
          const linked = await inTenantOf({ context }, () =>
            runAtCallSite("flush()", () =>
              txEm.attachRelation(entity, parentPk, propertyKey as never, key, { ignoreExisting }),
            ),
          );
          result.inserts += ignoreExisting ? linked.affected : 1;
        }
      }
    }
  }

  /**
   * The keys that link `rows` in a join table, each once, by their rendered
   * value. A row without its key, or with a key of several columns, has none.
   */
  private linkKeys(rows: Iterable<any>, relatedEntity: ClazzType<any>): Map<string, unknown> {
    const keys = new Map<string, unknown>();
    for (const row of rows) {
      const key = this.linkKey(row, relatedEntity);
      if (key !== undefined && key !== null) keys.set(renderKeyValue(key), key);
    }
    return keys;
  }

  /** Whether `row` is an instance, not a bare key, that has no key. */
  private isUnsaved(row: any, relatedEntity: ClazzType<any>): boolean {
    if (row === null || typeof row !== "object") return false;
    const key = this.linkKey(row, relatedEntity);
    return key === undefined || key === null;
  }

  /**
   * Whether a flush can write `diff` with nothing more queued. It cannot
   * when all the diff does is add unsaved rows to a `@ManyToMany` in a
   * buffer that does not cascade.
   */
  canWrite({ added, removed, snapshot }: CollectionDiff): boolean {
    if (snapshot.relationType !== "manyToMany" || this.options.cascade.persist) return true;
    return removed.length > 0 || !added.every((row) => this.isUnsaved(row, snapshot.relatedEntity));
  }

  /** The key a join table holds for `row`; a bare key is that already. */
  private linkKey(row: any, relatedEntity: ClazzType<any>): unknown {
    if (row === null || typeof row !== "object") return row;
    const { pkColumns } = this.idMap.getColumnInfo(relatedEntity);
    return pkColumns.length === 1 ? this.idMap.storedPkValue(row, relatedEntity) : undefined;
  }

  /**
   * The rows of a `@ManyToMany` diff to link, and the keys to unlink. Rows
   * are told apart by key: another instance of a linked row, or its bare
   * key, neither links it again nor leaves it unlinked.
   */
  private linkChanges(diff: CollectionDiff): { added: any[]; removed: unknown[] } {
    const { originalItems, relatedEntity } = diff.snapshot;
    const before = this.linkKeys(originalItems, relatedEntity);
    const removed = new Set(diff.removed);
    const kept = [...originalItems].filter((row) => !removed.has(row));
    const after = this.linkKeys([...kept, ...diff.added], relatedEntity);
    return {
      added: diff.added.filter((row) => {
        const key = this.linkKey(row, relatedEntity);
        return key === undefined || key === null || !before.has(renderKeyValue(key));
      }),
      removed: [...this.linkKeys(diff.removed, relatedEntity)]
        .filter(([rendered]) => !after.has(rendered))
        .map(([, key]) => key),
    };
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
      const { mappedBy } = snapshot;
      const childKeyOf = byRowClass(snapshot.relatedEntity, (rowClass) =>
        mappedBy
          ? this.childKeyAssigner(
              parentEntry.instance,
              parentEntry.entity,
              rowClass,
              mappedBy,
              snapshot.propertyKey,
            )
          : null,
      );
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

        const ChildEntity = rowClassOf(snapshot.relatedEntity, child);
        const childKey = childKeyOf(child)?.(child);
        const outcome = await this.saveCascadeChild(txEm, ChildEntity, child, visited, result, childKey);
        // The flush reaches a tracked child's own relations through its
        // entry. An untracked one has none, so they are cascaded here.
        if (!tracked) {
          await this.processCascadeInsertUpdate(
            txEm, ChildEntity, child, visited, result, linksAfter(false, outcome),
          );
        }
      }
    }

    // Removed children - orphan removal if enabled
    if (this.options.orphanRemoval) {
      const childInfo = this.idMap.getColumnInfo(snapshot.relatedEntity);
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
        if (reparented?.keys.has(this.idMap.rowKeyOf(snapshot.relatedEntity, child))) continue;

        const ChildEntity = rowClassOf(snapshot.relatedEntity, child);
        await onOwnTable(ChildEntity, () => txEm.delete(ChildEntity, criteria));
        result.deletes++;
        // The orphan's row is gone: a tracked orphan must leave the
        // identity map too, or a PK findOne serves the deleted row.
        onDeleted?.(ChildEntity, criteria);
      }
    }
  }

  /**
   * Process M2M collection diffs: insert the new rows, delete the pivot rows
   * of the removed ones, and note the links of the added ones.
   */
  async processManyToManyCollectionDiff(
    txEm: EntityManager,
    parentEntry: TrackedEntry,
    diff: CollectionDiff,
    visited: Set<EntityInstance>,
    result: BufferFlushResult,
  ): Promise<void> {
    const { entity, instance } = parentEntry;
    const { propertyKey, relatedEntity, joinTable } = diff.snapshot;
    if (this.options.cascade.persist) {
      await this.insertNewRows(txEm, relatedEntity, diff.added, visited, result);
    }
    if (!this.options.manyToManySync || !joinTable) return;

    const { added, removed } = this.linkChanges(diff);
    const collection = { propertyKey, joinTable, relatedEntity };
    const maybeLinked = diff.snapshot.unloaded === true || this.isLinkedFromBothSides(collection);
    this.deferLinks(entity, instance, collection, added, maybeLinked);
    const parentPk = this.idMap.storedPkValue(instance, entity);
    for (const key of removed) {
      // A row the active tenant cannot see is left alone, as detachRelation() does.
      const { affected } = await txEm.detachRelation(entity, parentPk, propertyKey as never, key);
      result.deletes += affected;
    }
  }

  /** Lists what {@link processManyToManyCollectionDiff} writes, for `preview()`. */
  previewManyToManyDiff(parentEntry: TrackedEntry, diff: CollectionDiff, run: PreviewRun): void {
    const { entity, instance } = parentEntry;
    const { relatedEntity, joinTable } = diff.snapshot;
    this.previewNewRows(relatedEntity, diff.added, run);
    if (!this.options.manyToManySync || !joinTable) return;

    const { added, removed } = this.linkChanges(diff);
    this.previewLinks(entity, instance, relatedEntity, joinTable, added, run);
    const parentPk = this.idMap.storedPkValue(instance, entity);
    for (const key of removed) {
      const link = linkIdentity(joinTable, renderKeyValue(parentPk), renderKeyValue(key));
      if (run.unlinked.has(link)) continue;
      run.unlinked.add(link);
      run.entries.push({
        action: "delete",
        entity: joinTable.name,
        criteria: { [joinTable.joinColumn]: parentPk, [joinTable.inverseJoinColumn]: key },
      });
    }
  }

  /**
   * Lists the rows {@link insertNewRows} inserts. Whether a row with a key
   * the application chose exists takes a query, so it is not listed.
   */
  private previewNewRows(RelatedEntity: ClazzType<any>, rows: readonly any[], run: PreviewRun): void {
    if (!this.options.cascade.persist) return;
    const { pkColumns } = this.idMap.getColumnInfo(RelatedEntity);
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      if (run.visited.has(row) || run.queued.has(row) || this.idMap.getTrackedEntry(row)) continue;
      if (pkColumns.every((pk) => row[pk] !== undefined && row[pk] !== null)) continue;
      this.previewSave(RelatedEntity, row, {}, run);
    }
  }

  /**
   * Lists one join-table INSERT for each of `rows`, with the keys already
   * known. A link its other side listed is not listed again.
   */
  private previewLinks(
    entity: ClazzType<any>,
    instance: EntityInstance,
    relatedEntity: ClazzType<any>,
    joinTable: JoinTableOption,
    rows: readonly any[],
    run: PreviewRun,
  ): void {
    if (this.idMap.getColumnInfo(relatedEntity).pkColumns.length !== 1) return;
    const parentPk = this.idMap.storedPkValue(instance, entity);
    const identify = (key: unknown, row: EntityInstance): string => {
      if (key !== undefined && key !== null) return renderKeyValue(key);
      if (!run.keyless.has(row)) run.keyless.set(row, run.keyless.size);
      return `row ${run.keyless.get(row)}`;
    };
    const removed = this.idMap.removedInstances();
    for (const row of rows) {
      if (row === null || row === undefined || removed.has(row)) continue;
      const key = this.linkKey(row, relatedEntity);
      const known = key !== undefined && key !== null;
      const link = linkIdentity(joinTable, identify(parentPk, instance), identify(key, row));
      if (run.linked.has(link)) continue;
      run.linked.add(link);
      const data: ColumnValueMap = {};
      if (parentPk != null) data[joinTable.joinColumn] = parentPk;
      if (known) data[joinTable.inverseJoinColumn] = key;
      run.links.push({ action: "insert", entity: joinTable.name, data });
    }
  }

  /** {@link previewChildKey} for each child of a `@OneToMany` to `RelatedEntity`, by its own class. */
  previewChildKeys(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    RelatedEntity: ClazzType<any>,
    mappedBy: string,
  ): (child: EntityInstance) => ColumnValueMap {
    return byRowClass(RelatedEntity, (rowClass) =>
      this.previewChildKey(instance, entityClass, rowClass, mappedBy),
    );
  }

  /**
   * The key `preview()` states for the children of a `@OneToMany` of
   * `instance`, by child property; empty while the parent has none.
   */
  private previewChildKey(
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
      if (parentPk != null) {
        const keyFor = (property: string) => this.idMap.carriedKey(ChildEntity, property, parentPk);
        Object.assign(key, foreignKeyValues(resolveFkWriteKeys(mappedBy, ChildEntity), keyFor));
      }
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
    run: PreviewRun,
  ): void {
    if (!this.options.cascade.persist) return;
    for (const rel of this.cascadingTargets(entityClass)) {
      const related = readLoadedRelationValue(instance, rel.propertyKey);
      if (!related || Array.isArray(related)) continue;
      if (run.visited.has(related) || run.queued.has(related) || this.idMap.getTrackedEntry(related)) continue;
      this.previewSave(rel.getRelatedEntity(), related, {}, run);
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
    run: PreviewRun,
  ): void {
    run.visited.add(row);
    entityClass = rowClassOf(entityClass, row);
    this.previewReferencedRows(entityClass, row, run);
    const { columnNames, pkColumns } = this.idMap.getColumnInfo(entityClass);
    const data: ColumnValueMap = {};
    for (const col of columnNames) {
      if (row[col] !== undefined) data[col] = row[col];
    }
    Object.assign(data, key);
    run.entries.push(buildSavePreviewEntry(entityClass.name, data, pkColumns));
    if (this.idMap.getTrackedEntry(row)) return;
    this.collectCascadePreviewInserts(entityClass, row, run);
  }

  /** The key `preview()` states for `related`, the counterpart of `instance` through `rel`. */
  previewCounterpartKey(
    instance: EntityInstance,
    rel: CounterpartRelation,
    related: EntityInstance,
  ): ColumnValueMap {
    const key: ColumnValueMap = {};
    for (const field of this.keyFieldsOf(rowClassOf(rel.relatedEntity, related), rel.relation)) {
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
   * M2M rows, and M2M pivot rows. Mirrors that method's
   * traversal and gating; used by `WriteBuffer.preview()`.
   *
   * DB-generated PKs are unknown before the flush, so FK / pivot values
   * derived from them are omitted from the entry data (the operations are
   * still listed).
   */
  collectCascadePreviewInserts(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    run: PreviewRun,
  ): void {
    const collections = this.linkedCollections(entityClass, instance);
    if (this.options.manyToManySync) {
      for (const { relatedEntity, joinTable, rows } of collections) {
        this.previewLinks(entityClass, instance, relatedEntity, joinTable, rows, run);
      }
    }
    if (!this.options.cascade.persist) return;

    // @OneToMany cascade
    const oneToManyMeta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
    for (const rel of oneToManyMeta) {
      if (!hasCascade(rel.cascade, "insert") && !hasCascade(rel.cascade, "update")) continue;
      const children = readLoadedRelationValue(instance, rel.propertyKey);
      if (!Array.isArray(children) || children.length === 0) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const keyOf = this.previewChildKeys(instance, entityClass, RelatedEntity, rel.mappedBy);

      for (const child of children) {
        // A queued child is listed where the persist step inserts it.
        if (run.visited.has(child) || run.queued.has(child)) continue;
        this.previewSave(RelatedEntity, child, keyOf(child), run);
      }
    }

    // @OneToOne cascade, inverse side
    for (const rel of this.savedCounterparts(entityClass)) {
      const related = readLoadedRelationValue(instance, rel.property);
      if (!related || Array.isArray(related)) continue;
      if (run.visited.has(related) || run.queued.has(related)) continue;
      const key = this.previewCounterpartKey(instance, rel, related);
      this.previewSave(rel.relatedEntity, related, key, run);
    }

    for (const { relatedEntity, rows } of collections) this.previewNewRows(relatedEntity, rows, run);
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
    ownRow = false,
  ): Promise<void> {
    const key = `${this.idMap.classLabel(entityClass)}:${renderCriteria(criteria)}`;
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
        for (const childCriteria of await this.compositeChildCriteria(txEm, entityClass, parts, criteria, ownRow)) {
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
      if (criteria[referencedCol] == null && parentPks.includes(referencedCol)) continue;
      const convert = this.idMap.keyConversion(entityClass, referencedCol, ChildEntity, fkColumn);
      const keys = await this.matchedKeys(txEm, entityClass, criteria, referencedCol, referencedCol, convert, ownRow);
      if (keys != null) await this.collectChildDeletes(txEm, ChildEntity, { [fkColumn]: keys }, out, visited);
    }

    // O2O cascade delete (owning side - has joinColumn)
    const o2oMeta: any[] =
      Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];

    for (const rel of o2oMeta) {
      if (!hasCascade(rel.option?.cascade, "delete")) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const relatedPkCols = this.idMap.getColumnInfo(RelatedEntity).pkColumns;

      // If we have the FK value, build criteria for the related entity
      const [field] = this.keyFieldsOf(entityClass, rel.propertyKey);
      const stated = isOtherProperty(columnsOf(entityClass), rel.joinColumn) ? field?.property : rel.joinColumn;
      if (stated && criteria[stated] != null) {
        const relCriteria: ColumnValueMap = {};
        if (relatedPkCols.length === 1) {
          const convert = this.idMap.keyConversion(entityClass, stated, RelatedEntity, relatedPkCols[0]);
          const property = field?.property ?? stated;
          const keys = await this.matchedKeys(txEm, entityClass, criteria, stated, property, convert, ownRow);
          if (keys != null) relCriteria[relatedPkCols[0]] = keys;
        }
        if (Object.keys(relCriteria).length > 0) {
          await this.collectCascadeDeletes(txEm, RelatedEntity, relCriteria, out, visited);
          out.push({ entity: RelatedEntity, criteria: relCriteria });
        }
      }
    }
  }

  /** The rows a delete by `criteria` removes, or for `ownRow` the one of `entityClass` itself. */
  private async matchedRows(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    criteria: ColumnValueMap,
    ownRow: boolean,
  ): Promise<EntityInstance[]> {
    const option = { where: criteria, withDeleted: true } as any;
    return ownRow ? this.idMap.ownRows(txEm, entityClass, option) : txEm.find(entityClass, option);
  }

  /**
   * The key, or list of keys, that the rows `criteria` matches hold in the
   * column it names as `field`, through `convert`. They are read from the
   * rows, which hold them under `property`, when the criteria do not name the
   * column, or give it an operator that `convert` cannot take. Undefined when
   * no row has one.
   */
  private async matchedKeys(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    criteria: ColumnValueMap,
    field: string,
    property: string,
    convert: ((value: unknown) => unknown) | undefined,
    ownRow: boolean,
  ): Promise<unknown> {
    const stated = criteria[field];
    if (stated != null && !(convert && isOperatorObject(stated))) return convertKeys(stated, convert);
    const rows = await this.matchedRows(txEm, entityClass, criteria, ownRow);
    const held = rows.map((row) => row[property]).filter((key) => key != null);
    const keys = [...new Set(held)];
    return keys.length === 0 ? undefined : convertKeys(keys.length === 1 ? keys[0] : keys, convert);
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
    parts: readonly OneToManyKeyPart[],
    criteria: ColumnValueMap,
    ownRow: boolean,
  ): Promise<ColumnValueMap[]> {
    const readable = parts.every((part) => !part.convert || isKeyValue(criteria[part.parentProperty]));
    const stated = readable ? this.idMap.oneToManyCompositeKey(criteria, parts) : undefined;
    if (stated) return [stated];
    const keys = new Map<string, ColumnValueMap>();
    for (const parent of await this.matchedRows(txEm, entityClass, criteria, ownRow)) {
      const key = this.idMap.oneToManyCompositeKey(parent, parts);
      const id = key && compositeKeyOf(Object.values(key));
      if (id !== undefined && !keys.has(id)) keys.set(id, key!);
    }
    return [...keys.values()];
  }

  /**
   * Invoke `cb` for every related instance reachable through LOADED relation
   * values — the same relations the cascade write paths mutate (O2M, O2O,
   * M2M, from both sides). Unlike {@link propagateToRelations}, unloaded lazy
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

    for (const { rows } of this.linkedCollections(entityClass, instance)) {
      for (const row of rows) {
        if (row !== null && typeof row === "object") cb(row);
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
