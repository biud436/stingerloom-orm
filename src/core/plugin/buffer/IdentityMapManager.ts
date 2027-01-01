/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../../utils";
import { COLUMN_TOKEN } from "../../../decorators/Column";
import { VERSION_TOKEN } from "../../../decorators/Version";
import { CREATE_TIMESTAMP_TOKEN } from "../../../decorators/CreateTimestamp";
import { UPDATE_TIMESTAMP_TOKEN } from "../../../decorators/UpdateTimestamp";
import { DELETED_AT_TOKEN } from "../../../decorators/DeletedAt";
import { isNonTenantEntity } from "../../../decorators/TenantColumn";
import { tenantFieldOf, type TenantField } from "../../entity-manager/tenant-field";
import { ColumnMetadata } from "../../../scanner/ColumnScanner";
import { FindOption } from "../../../dialects/FindOption";
import { requestedRelationNames } from "../../RelationTree";
import { OrmError } from "../../../errors/OrmError";
import { OrmErrorCode } from "../../../errors/OrmErrorCode";
import { MetadataContext } from "../../../metadata/MetadataContext";
import { hasTablePerTenant, readContext, type TenantTables } from "../../entity-manager/read-context";
import { InheritanceResolver } from "../../InheritanceResolver";
import { declaredComputedColumns } from "../../generators/entityColumns";
import { isTpcPolymorphicRoot } from "../../TpcUnionSource";
import { rowClassOf } from "../../rowClass";
import { writeOnlyChanges } from "../../entity-manager/unchanged-columns";
import { markUnloaded } from "../../LazyLoader";
import {
  RelationMetadataResolver,
  isCompositeJoin,
  referencedColumnIn,
  type SharedJoinColumn,
} from "../../RelationMetadataResolver";
import {
  sameKeyValue,
  sharedColumnConflict,
  sharedPrimaryKeyConflict,
  renderCriteria,
} from "../../entity-manager/CompositeKey";
import { InvalidQueryError } from "../../../errors/InvalidQueryError";
import { carriedKey, columnsOf, isOtherProperty, keyConversion, storedKeyValue } from "../../relationKeys";
import { readLoadedRelationValue, type CounterpartRelation } from "./CollectionTracker";
import { ONE_TO_ONE_TOKEN } from "../../../decorators/OneToOne";
import { PluginContext } from "../PluginContext";
import { EntityState } from "./EntityUnitState";
import { bytesOf, deepEquals, holdsSameKey } from "./BufferStrategy";
import type { TrackedEntry } from "./BufferEntry";
import { inTenantOf, type TenantContext } from "./TenantContext";
import type { EntityManager } from "../../EntityManager";

/**
 * Semantic type alias for entity instances crossing module boundaries.
 * Unavoidable `any` in a generic ORM — this alias provides clarity.
 */
export type EntityInstance = any;

/**
 * Column name → value mapping extracted from an entity instance.
 */
export type ColumnValueMap = Record<string, any>;

/**
 * A foreign key the entity's own row holds — the join column of a
 * `@ManyToOne` or an owning `@OneToOne` — as the buffer reads and writes it:
 * through an instance property, like every other column. A key over several
 * columns is one field per column.
 */
export interface ForeignKeyField {
  /** The entity whose rows hold the key. */
  entity: ClazzType<any>;
  /** The relation property (`author`). */
  relation: string;
  /**
   * The instance property holding the key: the declared `@Column` on the
   * join column, otherwise `fkProperty`, otherwise `${relation}Id` — the
   * property reads hydrate the key into. A column of a key over several
   * columns has no `fkProperty` or `${relation}Id`: it is held under its
   * column name.
   */
  property: string;
  /** The join column. */
  column: string;
  /** Whether a declared `@Column` is the join column (then `property` is already a column). */
  declared: boolean;
  /** The related entity. */
  getTarget: () => ClazzType<unknown>;
  /** The related column the key is, when not the primary key. */
  references?: string;
  /** For a key over several columns: every join column of the relation, in order. */
  keyColumns?: readonly string[];
  /**
   * For a key over several columns: set when the entity's primary key or
   * another relation's key also holds the column. Clearing the relation
   * leaves such a column alone.
   */
  shared?: SharedJoinColumn;
}

/** One column of a parent's key that the rows of a OneToMany hold. */
export interface OneToManyKeyPart {
  childProperty: string;
  /** The parent property whose value it holds. */
  parentProperty: string;
  /** Turns the parent's value into the child's, when they differ in form. */
  convert?: (value: unknown) => unknown;
}

/** A foreign key whose target had no key yet when the flush reached the row. */
export interface PendingForeignKey {
  field: ForeignKeyField;
  /** The related instance, keyless when it was read. */
  target: EntityInstance;
}

/**
 * Manages the Identity Map and entity metadata helpers for WriteBuffer.
 *
 * The Identity Map ensures that the same database row (identified by
 * entity class + PK) is always represented by the same object reference.
 *
 * When `maxSize` is set, applies LRU eviction to keep the map bounded.
 * Dirty, NEW, and REMOVED entities are never evicted.
 */
export class IdentityMapManager {
  readonly identityMap = new Map<string, EntityInstance>();
  readonly stateMap = new Map<EntityInstance, string>();
  private readonly ctx: PluginContext;
  private readonly inheritance = new InheritanceResolver();
  private readonly relations = new RelationMetadataResolver();
  private readonly foreignKeyFieldCache = new Map<ClazzType<any>, ForeignKeyField[]>();
  private readonly counterpartCache = new Map<ClazzType<any>, CounterpartRelation[]>();
  private _maxSize: number | undefined;
  /**
   * External reference to the WriteBuffer's trackedEntries map.
   * Set once by WriteBuffer after construction via `setTrackedEntries()`.
   * Used by eviction to skip dirty entities.
   */
  private trackedEntries?: Map<any, TrackedEntry>;
  private snapshotStrategy?: {
    snapshot(instance: any, cols: string[]): Record<string, any>;
    diff(
      instance: any,
      snapshot: Record<string, any>,
      columnNames: string[],
      pkColumns: string[],
    ): Record<string, any> | null;
  };

  /** The classes in identity keys, by name (see {@link classLabel}). */
  private readonly classesByName = new Map<string, ClazzType<any>[]>();

  private readonly tenantTables: TenantTables;

  constructor(ctx: PluginContext) {
    this.ctx = ctx;
    this.tenantTables = {
      isPostgres: () => ctx.isPostgres(),
      getTenantStrategy: () => ctx.em.getTenantStrategy?.(),
      resolveEntitySchema: (entity) => ctx.em.resolveEntitySchema?.(entity as ClazzType<any>),
    };
  }

  /**
   * Configure the maximum Identity Map size for LRU eviction.
   */
  setMaxSize(max: number | undefined): void {
    this._maxSize = max;
  }

  get maxSize(): number | undefined {
    return this._maxSize;
  }

  /**
   * Link the WriteBuffer's trackedEntries and snapshot strategy
   * so eviction can check dirtiness.
   */
  setTrackedEntries(
    entries: Map<any, TrackedEntry>,
    strategy: {
      snapshot(instance: any, cols: string[]): Record<string, any>;
      diff(
        instance: any,
        snapshot: Record<string, any>,
        columnNames: string[],
        pkColumns: string[],
      ): Record<string, any> | null;
    },
  ): void {
    this.trackedEntries = entries;
    this.snapshotStrategy = strategy;
  }

  /**
   * The tracked entry for an instance, if the buffer is tracking it.
   * Returns undefined when the trackedEntries map was never linked — callers
   * then fall back to untracked (save-always) semantics.
   */
  getTrackedEntry(instance: EntityInstance): TrackedEntry | undefined {
    return this.trackedEntries?.get(instance);
  }

  /** Column diff of a tracked entry against its snapshot (null = clean). */
  diffTracked(entry: TrackedEntry): ColumnValueMap | null {
    if (!this.snapshotStrategy) return null;
    return this.snapshotStrategy.diff(
      this.foreignKeyView(entry.instance, entry.entity),
      entry.snapshot,
      entry.columnNames,
      entry.pkColumns,
    );
  }

  /** Re-baseline a tracked entry's snapshot to the instance's current state. */
  rebaselineSnapshot(entry: TrackedEntry): void {
    if (!this.snapshotStrategy) return;
    entry.snapshot = this.snapshotStrategy.snapshot(entry.instance, entry.columnNames);
  }

  /** The rows the running flush wrote but does not track yet: the values of each, and its identity key. */
  private written = new Map<EntityInstance, { values: ColumnValueMap; key: string }>();

  /** Starts a flush that has written nothing yet. */
  resetWritten(): void {
    this.written = new Map();
  }

  /**
   * Notes that the row of `instance` now holds its current values. A tracked
   * entity gets them as its baseline, and another one when it is tracked.
   * Until then a listener that loads the row gets this instance.
   */
  noteWritten(instance: EntityInstance): void {
    const entry = this.getTrackedEntry(instance);
    if (entry) {
      this.rebaselineSnapshot(entry);
      return;
    }
    if (!this.snapshotStrategy) return;
    const entityClass = instance.constructor as ClazzType<any>;
    const { columnNames, pkColumns } = this.getColumnInfo(entityClass);
    // A key that only the database knows cannot be tracked. The cascade or
    // the end of the flush refuses such a row, and says what it needs.
    if (pkColumns.some((pk) => instance[pk] === undefined || instance[pk] === null)) return;
    const key = this.buildIdentityKey(entityClass, instance, pkColumns);
    if (!this.identityMap.has(key)) this.identityMap.set(key, instance);
    this.written.set(instance, { values: this.snapshotStrategy.snapshot(instance, columnNames), key });
  }

  /** What {@link noteWritten} noted for an instance that is not tracked. */
  writtenValues(instance: EntityInstance): ColumnValueMap | undefined {
    return this.written.get(instance)?.values;
  }

  /** Takes the key of a tracked entry out of the Identity Map, unless another instance has it by now. */
  forgetKey({ key, instance }: TrackedEntry): void {
    if (this.identityMap.get(key) === instance) this.identityMap.delete(key);
  }

  /**
   * What the buffer last knew of each instance it stopped tracking by
   * itself, and whether its row is gone. A loaded collection may go on
   * holding one. Its values are as old as that entry, so a cascade writes
   * what was changed on it since, and nothing when the row is gone.
   */
  private released = new WeakMap<EntityInstance, { entry: TrackedEntry; gone: boolean }>();

  /** Stops tracking an entry the application did not ask to let go of. */
  release(entry: TrackedEntry, trackedEntries: Map<EntityInstance, TrackedEntry>, gone = false): void {
    this.detachTracked(entry.instance, trackedEntries);
    this.released.set(entry.instance, { entry, gone });
  }

  /** Keeps what {@link release} noted of `instance`, and returns what puts it back. */
  keepReleased(instance: EntityInstance): () => void {
    const last = this.released.get(instance);
    const snapshot = last?.entry.snapshot;
    return () => {
      if (!last || !snapshot) return void this.released.delete(instance);
      last.entry.snapshot = snapshot;
      this.released.set(instance, last);
    };
  }

  /** Forgets {@link release} for `instance`, or for every instance. */
  forgetReleased(instance?: EntityInstance): void {
    if (instance) this.released.delete(instance);
    else this.released = new WeakMap();
  }

  /** The entry `instance` is tracked by, or was when the buffer released it. Undefined once its key was changed. */
  lastEntryOf(instance: EntityInstance): TrackedEntry | undefined {
    const entry = this.getTrackedEntry(instance);
    const last = entry ? undefined : this.released.get(instance);
    return last && !last.gone && this.hasKeyOf(last.entry) ? last.entry : entry;
  }

  /** Whether this buffer deleted the row of `instance`. Cleared or changed, its key stands for a new row. */
  isRowGone(instance: EntityInstance): boolean {
    const last = this.getTrackedEntry(instance) ? undefined : this.released.get(instance);
    return last !== undefined && last.gone && this.hasKeyOf(last.entry);
  }

  private hasKeyOf({ instance, pkColumns, snapshot }: TrackedEntry): boolean {
    return pkColumns.every((pk) => sameKeyValue(instance[pk], snapshot[pk]));
  }

  /** Whether collection or relation `property` of `parent` held `row` when the buffer last saw it. */
  heldBefore(row: EntityInstance, parent: EntityInstance, property: string): boolean {
    return !!this.getTrackedEntry(parent)?.collectionSnapshots?.some(
      (snapshot) => snapshot.propertyKey === property && snapshot.originalItems.has(row),
    );
  }

  /**
   * Tracks `entry` under the key its instance has now. An instance tracked
   * under that key already stands for a row that is gone, and is detached.
   */
  rekey(entry: TrackedEntry, trackedEntries: Map<EntityInstance, TrackedEntry>): void {
    const key = this.buildIdentityKey(entry.entity, entry.instance, entry.pkColumns);
    if (key === entry.key) return;
    const gone = trackedEntries.get(this.identityMap.get(key));
    if (gone) this.release(gone, trackedEntries, true);
    this.forgetKey(entry);
    entry.key = key;
    this.identityMap.set(key, entry.instance);
  }

  /** Forgets the rows of a flush that failed before it tracked them. */
  releaseWritten(): void {
    for (const [instance, { key }] of this.written) {
      if (this.identityMap.get(key) === instance && !this.getTrackedEntry(instance)) {
        this.identityMap.delete(key);
      }
    }
    this.resetWritten();
  }

  /**
   * The instances `remove()` took out and `persist()` did not bring back.
   * No cascade writes one, although a collection may still hold it.
   */
  removedInstances(): Set<EntityInstance> {
    const removed = new Set<EntityInstance>();
    for (const [instance, state] of this.stateMap) {
      if (state === EntityState.REMOVED) removed.add(instance);
    }
    return removed;
  }

  /**
   * Record an access to keep LRU order fresh.
   * Re-inserting into Map moves the key to the end (most-recently-used).
   */
  touch(key: string): void {
    if (this._maxSize === undefined) return;
    const val = this.identityMap.get(key);
    if (val !== undefined) {
      this.identityMap.delete(key);
      this.identityMap.set(key, val);
    }
  }

  /**
   * Evict least-recently-used clean entries if the map exceeds maxSize.
   * Dirty, NEW, and REMOVED entities are never evicted. Neither is one
   * whose relations `holdsRelationChange` reports as changed.
   */
  evictIfNeeded(holdsRelationChange?: (entry: TrackedEntry) => boolean): void {
    if (this._maxSize === undefined) return;
    if (this.identityMap.size <= this._maxSize) return;

    const toEvict = this.identityMap.size - this._maxSize;
    let evicted = 0;
    const keysToDelete: string[] = [];

    // Map iteration order = insertion order = oldest first (LRU candidates)
    for (const [key, instance] of this.identityMap) {
      if (evicted >= toEvict) break;
      if (this.isEvictable(instance, holdsRelationChange)) {
        keysToDelete.push(key);
        evicted++;
      }
    }

    for (const key of keysToDelete) {
      const instance = this.identityMap.get(key);
      this.identityMap.delete(key);
      if (instance !== undefined) {
        // Remove from trackedEntries if present (reference-only entries won't be there).
        // stateMap entry is deleted, not set to DETACHED — getState() falls back to
        // DETACHED for absent keys, and a strong Map entry would retain the instance
        // forever, defeating maxIdentityMapSize as a memory bound.
        const entry = this.trackedEntries?.get(instance);
        if (entry) this.released.set(instance, { entry, gone: false });
        this.trackedEntries?.delete(instance);
        this.stateMap.delete(instance);
      }
    }
  }

  /**
   * Check if an entity instance can be safely evicted.
   * Returns false for dirty, NEW, or REMOVED entities.
   */
  private isEvictable(
    instance: EntityInstance,
    holdsRelationChange?: (entry: TrackedEntry) => boolean,
  ): boolean {
    const state = this.stateMap.get(instance);
    if (state === EntityState.NEW || state === EntityState.REMOVED) return false;

    // Check if instance is snapshot-tracked and dirty
    if (this.trackedEntries && this.snapshotStrategy) {
      const entry = this.trackedEntries.get(instance);
      if (entry) {
        if (entry.explicitDirty) return false;
        if (this.diffTracked(entry) !== null) return false;
        if (holdsRelationChange?.(entry)) return false;
      }
    }

    return true;
  }

  /**
   * Whether an entity class is registered with the EntityManager.
   *
   * The non-throwing predicate for callers that treat an unregistered class
   * as "skip" (lazy injection, cascade walks) — use {@link validateEntity}
   * only where an unregistered class is a caller error.
   */
  isRegistered(entityClass: ClazzType<any>): boolean {
    return this.ctx.getEntities().includes(entityClass);
  }

  /**
   * Validate that an entity class is registered with the EntityManager.
   *
   * @throws OrmError with code `ENTITY_METADATA_NOT_FOUND` — callers that
   *         need to distinguish this from other failures match on the code,
   *         never on the message.
   */
  validateEntity(entityClass: ClazzType<any>): void {
    if (!this.isRegistered(entityClass)) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Cannot track instance of "${entityClass.name}": not a registered entity. ` +
        `Make sure the class is decorated with @Entity() and registered with the EntityManager.`,
      );
    }
  }

  /**
   * Get the entity's column **property keys** and PK property keys.
   *
   * These are PROPERTY names (e.g. "fullName"), NOT DB column names. Every
   * buffer consumer uses them to read/write instance fields, snapshot for
   * dirty-checking, build identity keys, or hand data to `em.save`/`em.update`
   * (which map property → column themselves). Under a NamingStrategy the
   * @Column metadata's `name` becomes the snake_case DB column (e.g.
   * "full_name") which the instance never carries — reading `instance[name]`
   * yielded `undefined`, silently dropping renamed columns and throwing on a
   * camelCase PK. For raw SQL identifiers (the opt-in batch paths) use
   * {@link getColumnBindings} instead, which pairs each property with its DB
   * column.
   */
  getColumnInfo(entityClass: ClazzType<any>): {
    columnNames: string[];
    pkColumns: string[];
  } {
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];

    const columnNames = columns.map((c) => c.propertyKey ?? c.name);
    const pkColumns = columns
      .filter((c) => c.options?.primary)
      .map((c) => c.propertyKey ?? c.name);

    // A foreign key with no declared @Column is still a column of the row:
    // snapshot, diff and the save payload carry it under its FK property.
    for (const field of this.foreignKeyFields(entityClass)) {
      if (!field.declared && !columnNames.includes(field.property)) {
        columnNames.push(field.property);
      }
    }

    return { columnNames, pkColumns };
  }

  /**
   * The foreign keys `entityClass`'s rows hold (see {@link ForeignKeyField}),
   * read through the same relation metadata the core write path uses.
   */
  foreignKeyFields(entityClass: ClazzType<any>): ForeignKeyField[] {
    const cached = this.foreignKeyFieldCache.get(entityClass);
    if (cached) return cached;
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const fields: ForeignKeyField[] = [];
    for (const rel of this.relations.resolveForeignKeyRelations(entityClass)) {
      if (isCompositeJoin(rel)) {
        const pairs = this.relations.resolveJoinColumnPairs(rel, rel.getRelatedEntity() as ClazzType<any>);
        if (!pairs) continue;
        const keyColumns = pairs.map((pair) => pair.joinColumn);
        for (const pair of pairs) {
          const backing = columns.find((c) => c.name === pair.joinColumn);
          fields.push({
            entity: entityClass,
            relation: rel.propertyKey,
            property: backing ? (backing.propertyKey ?? backing.name) : pair.joinColumn,
            column: pair.joinColumn,
            declared: !!backing,
            getTarget: rel.getRelatedEntity,
            references: pair.referenced.name,
            keyColumns,
            shared: rel.sharedColumns?.get(pair.joinColumn),
          });
        }
        continue;
      }
      const backing = columns.find((c) => c.name === rel.joinColumn);
      const property = backing
        ? (backing.propertyKey ?? backing.name)
        : (rel.fkProperty ?? rel.keyProperty);
      // The key must never be written over the relation property itself.
      if (property === rel.propertyKey) continue;
      fields.push({
        entity: entityClass,
        relation: rel.propertyKey,
        property,
        column: rel.joinColumn,
        declared: !!backing,
        getTarget: rel.getRelatedEntity,
        references: rel.references,
      });
    }
    this.foreignKeyFieldCache.set(entityClass, fields);
    return fields;
  }

  /** What names the column of `field` in criteria: its name, or the property when that name is ambiguous. */
  criteriaField(field: ForeignKeyField): string {
    const byProperty = field.declared || isOtherProperty(columnsOf(field.entity), field.column);
    return byProperty ? field.property : field.column;
  }

  /**
   * The `@OneToOne` relations of `entityClass` whose key the related row
   * holds: the relation names its `inverseSide`, and that side has the join
   * column.
   */
  counterpartRelations(entityClass: ClazzType<any>): CounterpartRelation[] {
    const cached = this.counterpartCache.get(entityClass);
    if (cached) return cached;
    const counterparts: CounterpartRelation[] = [];
    for (const rel of (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? []) as any[]) {
      const relation: string | undefined = rel.inverseSide;
      if (!relation) continue;
      if (this.foreignKeyFields(entityClass).some((f) => f.relation === rel.propertyKey)) continue;
      const relatedEntity = rel.getRelatedEntity();
      if (!this.foreignKeyFields(relatedEntity).some((f) => f.relation === relation)) continue;
      counterparts.push({
        property: rel.propertyKey,
        relation,
        relatedEntity,
        cascade: rel.option?.cascade,
      });
    }
    this.counterpartCache.set(entityClass, counterparts);
    return counterparts;
  }

  /**
   * The key a related instance contributes to a foreign key: its value of
   * the referenced column (the primary key unless `references` names
   * another), in the form the row carries it under `field`. Undefined or
   * null while the instance has none.
   */
  referencedKeyOf(target: EntityInstance, field: ForeignKeyField): unknown {
    const property = this.referencedProperty(field);
    if (!property) return undefined;
    const Target = field.getTarget() as ClazzType<any>;
    const convert = this.keyConversion(Target, property, field.entity, field.property);
    return convert ? convert(target[property]) : target[property];
  }

  /**
   * Where the own side of `child` puts it, a row that the `@OneToMany`
   * `property` of `parent` held when the buffer last saw it: still with that
   * parent, with another row, or with none. The key the parent had then
   * counts as its own, as its children follow a change of it.
   */
  placeOf(
    child: EntityInstance,
    parent: EntityInstance,
    property: string,
    relation: string | undefined,
  ): "here" | "elsewhere" | "nowhere" {
    const entry = this.getTrackedEntry(parent);
    if (!entry || !relation || !this.heldBefore(child, parent, property)) return "here";
    const ChildEntity = child.constructor as ClazzType<any>;
    const { view, pending } = this.foreignKeyState(child, ChildEntity);
    const awaited = pending.find(({ field }) => field.relation === relation);
    if (awaited) return awaited.target === parent ? "here" : "elsewhere";
    let place: "here" | "elsewhere" | "nowhere" = "here";
    for (const field of this.foreignKeyFields(ChildEntity)) {
      if (field.relation !== relation) continue;
      const key = view[field.property];
      if (key === null) return "nowhere";
      if (key === undefined || holdsSameKey(key, this.referencedKeyOf(parent, field))) continue;
      const known = typeof entry.snapshot[this.referencedProperty(field) ?? ""] !== "symbol";
      if (known && !holdsSameKey(key, this.referencedKeyOf(entry.snapshot, field))) place = "elsewhere";
    }
    return place;
  }

  /**
   * What turns a key that a row of `from` holds under `fromField` into the
   * form a row of `to` holds it in under `toField` (see `keyConversion` in
   * relationKeys). Undefined when both hold the same value.
   */
  keyConversion(
    from: ClazzType<any>,
    fromField: string,
    to: ClazzType<any>,
    toField: string,
  ): ((value: unknown) => unknown) | undefined {
    return keyConversion(
      { entity: from, columns: columnsOf(from), field: fromField },
      { entity: to, columns: columnsOf(to), field: toField },
    );
  }

  /** A key as the database holds it, in the form a row of `entityClass` carries it under `field`. */
  carriedKey(entityClass: ClazzType<any>, field: string, stored: unknown): unknown {
    return carriedKey(entityClass, columnsOf(entityClass), field, stored);
  }

  /** The single-column primary key of `instance` as the database holds it, which a join table takes. */
  storedPkValue(instance: EntityInstance, entityClass: ClazzType<any>): unknown {
    const value = this.getParentPkValue(instance, entityClass);
    const keys = columnsOf(entityClass).filter((col) => col.options?.primary);
    return keys.length === 1 ? storedKeyValue(keys[0], value) : value;
  }

  /**
   * The property of the related entity a foreign key holds: the column
   * `references` names, otherwise the primary key.
   */
  referencedProperty(field: ForeignKeyField): string | undefined {
    const TargetClass = field.getTarget() as ClazzType<any>;
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, TargetClass.prototype) ?? [];
    const column = referencedColumnIn(columns, field.references);
    return column ? (column.propertyKey ?? column.name) : undefined;
  }

  /**
   * The foreign-key values `instance`'s loaded relations state, by FK
   * property, with the precedence `save()` applies: a relation set to
   * `null` clears the key, a related instance contributes its referenced
   * key, a bare value is the key itself. An unloaded relation (a lazy proxy)
   * or one never set says nothing, leaving the FK property as it is.
   *
   * A related instance without its key yet is returned as pending: a row
   * this flush inserts later, whose key is only known then.
   */
  resolveForeignKeys(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    exceptRelation?: string,
  ): { values: Map<string, unknown>; pending: PendingForeignKey[] } {
    const values = new Map<string, unknown>();
    const pending: PendingForeignKey[] = [];
    if (instance === null || typeof instance !== "object") return { values, pending };
    const stated = new Map<string, { field: ForeignKeyField; key: unknown }>();
    for (const field of this.foreignKeyFields(entityClass)) {
      if (field.relation === exceptRelation) continue;
      const own = Object.getOwnPropertyDescriptor(instance, field.relation);
      if (!own || !("value" in own) || own.value === undefined) continue;
      if (own.value === null) {
        if (this.isHidden(instance, field)) continue;
        // A column the primary key or another relation's key also holds
        // keeps its value, as save() leaves it. So does the tenant column.
        if (!field.shared && !this.keepsTenant(entityClass, field, instance)) values.set(field.property, null);
        continue;
      }
      if (typeof own.value !== "object") {
        if (field.keyColumns) {
          const target = field.getTarget() as ClazzType<any>;
          throw new InvalidQueryError(
            `Relation "${field.relation}" holds a foreign key over several columns (${field.keyColumns.join(", ")}), so the ${typeof own.value} it received cannot stand for it.`,
            `Pass the related ${target.name} (an object with its key properties is enough), or null to clear the key.`,
          );
        }
        this.assertSharedKeyAgrees(instance, field, own.value, stated);
        values.set(field.property, own.value);
        continue;
      }
      const target = readLoadedRelationValue(instance, field.relation);
      if (!target || Array.isArray(target)) continue;
      const key = this.referencedKeyOf(target, field);
      if (key === undefined || key === null) {
        pending.push({ field, target });
      } else {
        this.assertSharedKeyAgrees(instance, field, key, stated);
        values.set(field.property, key);
      }
    }
    return { values, pending };
  }

  /**
   * Refuses a cascade that writes the key of a parent (`key`, by child
   * property, see {@link oneToManyKeyParts}) into a child whose primary key,
   * or another loaded relation, gives a shared column of relation
   * `mappedBy` another value. Writing it would move the child to another
   * primary key, or point that relation at another row.
   */
  assertCascadeKeyAgrees(
    child: EntityInstance,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
    key: Record<string, unknown>,
  ): void {
    const fields = this.foreignKeyFields(ChildEntity);
    for (const field of fields) {
      if (field.relation !== mappedBy || !field.shared || !(field.property in key)) continue;
      const value = key[field.property];
      this.assertSharedKeyAgrees(child, field, value);
      for (const other of field.shared.relations) {
        const otherField = fields.find(
          (f) => f.relation === other.rel.propertyKey && f.column === field.column,
        );
        if (!otherField) continue;
        const stated = this.loadedKeyOf(child, otherField);
        if (stated !== undefined && stated !== null && !sameKeyValue(stated, value)) {
          throw sharedColumnConflict(mappedBy, other.rel.propertyKey, field.column);
        }
      }
    }
  }

  /**
   * The key a loaded relation of `instance` gives `field`'s column: the
   * related instance's referenced value, or a bare key. Undefined for a
   * relation that is not loaded or not set, so no lazy relation is read.
   */
  private loadedKeyOf(instance: EntityInstance, field: ForeignKeyField): unknown {
    const own = Object.getOwnPropertyDescriptor(instance, field.relation);
    if (!own || !("value" in own) || own.value === undefined || own.value === null) return undefined;
    if (typeof own.value !== "object") return field.keyColumns ? undefined : own.value;
    const target = readLoadedRelationValue(instance, field.relation);
    if (!target || Array.isArray(target)) return undefined;
    return this.referencedKeyOf(target, field);
  }

  /**
   * Refuses a key that gives a shared join column (see
   * {@link ForeignKeyField.shared}) a value other than the row's primary key
   * property, or another relation `stated` already read, gives it. save()
   * refuses the same keys.
   */
  assertSharedKeyAgrees(
    instance: EntityInstance,
    field: ForeignKeyField,
    key: unknown,
    stated?: Map<string, { field: ForeignKeyField; key: unknown }>,
  ): void {
    const prior = stated?.get(field.column);
    if (prior && prior.field.relation !== field.relation) {
      if ((field.shared || prior.field.shared) && !sameKeyValue(prior.key, key)) {
        throw sharedColumnConflict(field.relation, prior.field.relation, field.column);
      }
    } else {
      stated?.set(field.column, { field, key });
    }
    const primaryKey = field.shared?.primaryKey;
    if (primaryKey) {
      const property = primaryKey.propertyKey ?? primaryKey.name;
      const current = instance[property];
      if (current !== undefined && current !== null && !sameKeyValue(current, key)) {
        throw sharedPrimaryKeyConflict(field.relation, field.column, property);
      }
    }
  }

  /** By instance, the foreign keys whose row its read left out (see {@link noteHiddenTargets}). */
  private readonly hiddenTargets = new WeakMap<EntityInstance, Map<string, unknown>>();

  /**
   * Notes the relations that a read gave `instance` as `null` although its
   * foreign key is set: the row they name is soft-deleted, belongs to another
   * tenant or does not exist. Nobody cleared such a relation, so it does not
   * clear the key while the key stays what the read found.
   */
  noteHiddenTargets(instance: EntityInstance, entityClass: ClazzType<any>): void {
    for (const field of this.foreignKeyFields(entityClass)) {
      const own = Object.getOwnPropertyDescriptor(instance, field.relation);
      // A row holds a key that no property is declared for under its column.
      const key = instance[field.property];
      const read = key ?? instance[field.column];
      if (!own || own.value !== null || read === null || read === undefined) continue;
      let hidden = this.hiddenTargets.get(instance);
      if (!hidden) this.hiddenTargets.set(instance, (hidden = new Map()));
      hidden.set(field.property, key);
    }
  }

  private isHidden(instance: EntityInstance, field: ForeignKeyField): boolean {
    const hidden = this.hiddenTargets.get(instance);
    if (!hidden?.has(field.property)) return false;
    const key = instance[field.property];
    const read = hidden.get(field.property);
    return key === read || holdsSameKey(key, read);
  }

  /** The relations {@link pointRelationAt} set during the running flush. */
  private pointedRelations: Array<{ child: EntityInstance; relation: string; target: EntityInstance }> = [];

  /** Starts a flush that has pointed no relation yet. */
  resetPointedRelations(): void {
    this.pointedRelations = [];
  }

  /**
   * States on `child` that its relation points at `target`, the row a
   * cascade gives it the key of. The relation may still name the row it
   * left, or hold a lazy proxy that would load that row, and the next flush
   * would read its key back from there.
   *
   * The property is not enumerable: `target` holds `child` in turn, and a
   * back-reference the caller did not set must not make their graph cyclic
   * for `JSON.stringify`.
   */
  pointRelationAt(child: EntityInstance, relation: string, target: EntityInstance): void {
    const own = Object.getOwnPropertyDescriptor(child, relation);
    if (own && "value" in own && own.value === target) return;
    Object.defineProperty(child, relation, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: target,
    });
    this.pointedRelations.push({ child, relation, target });
  }

  /** The row each getter {@link settlePointedRelations} installed returns. */
  private readonly settledTargets = new WeakMap<() => unknown, EntityInstance>();

  /**
   * The relations of `instance` that name another row than its foreign key
   * properties do. A relation that is not loaded names none, and neither is
   * one compared whose key `read`, a row read from the database, leaves out.
   */
  staleRelations(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    read: EntityInstance = instance,
  ): Set<string> {
    const stale = new Set<string>();
    for (const field of this.foreignKeyFields(entityClass)) {
      const own = Object.getOwnPropertyDescriptor(instance, field.relation);
      if (!own || read[field.property] === undefined) continue;
      const settled = own.get && this.settledTargets.get(own.get);
      let named: unknown;
      if (settled) named = this.referencedKeyOf(settled, field);
      else if (!("value" in own) || own.value === undefined) continue;
      // Clearing a relation leaves a column that the row keeps for something else.
      else if (own.value === null) {
        if (field.shared || this.keepsTenant(entityClass, field, instance) || this.isHidden(instance, field)) continue;
        named = null;
      } else named = this.loadedKeyOf(instance, field);
      if (!holdsSameKey(instance[field.property], named)) stale.add(field.relation);
    }
    return stale;
  }

  /**
   * Turns the relations the flush pointed at a parent into accessors, as an
   * unloaded lazy relation is one: the foreign key property is what the next
   * flush reads, and a relation the caller assigns becomes a plain
   * enumerable value.
   */
  settlePointedRelations(): void {
    for (const { child, relation, target } of this.pointedRelations) {
      const assign = (value: unknown): void => {
        Object.defineProperty(child, relation, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      };
      const own = Object.getOwnPropertyDescriptor(child, relation);
      if (!own || !("value" in own) || own.enumerable) continue;
      if (own.value !== target) {
        assign(own.value);
        continue;
      }
      const get = (): EntityInstance => target;
      Object.defineProperty(child, relation, { configurable: true, enumerable: false, get, set: assign });
      this.settledTargets.set(get, target);
      markUnloaded(child, relation);
    }
    this.pointedRelations = [];
  }

  /**
   * Writes the foreign keys `instance`'s relations state onto their FK
   * properties (see {@link resolveForeignKeys}), returning the ones whose
   * target has no key yet.
   */
  syncForeignKeys(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    exceptRelation?: string,
  ): PendingForeignKey[] {
    const { values, pending } = this.resolveForeignKeys(instance, entityClass, exceptRelation);
    for (const [property, value] of values) {
      if (!holdsSameKey(instance[property], value)) instance[property] = value;
    }
    return pending;
  }

  /**
   * `instance` as a diff sees it once its relations are written onto the FK
   * properties — without touching the instance, for the read-only views
   * (`dirty()`, `preview()`, eviction checks).
   */
  foreignKeyView(instance: EntityInstance, entityClass: ClazzType<any>): EntityInstance {
    return this.foreignKeyState(instance, entityClass).view;
  }

  /** {@link foreignKeyView}, with the keys whose target has none yet. */
  foreignKeyState(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
  ): { view: EntityInstance; pending: PendingForeignKey[] } {
    const { values, pending } = this.resolveForeignKeys(instance, entityClass);
    let view: EntityInstance | undefined;
    for (const [property, value] of values) {
      if (holdsSameKey(instance[property], value)) continue;
      view ??= Object.create(instance);
      Object.defineProperty(view, property, { value, enumerable: true, writable: true });
    }
    return { view: view ?? instance, pending };
  }

  /**
   * Get property-key → DB-column-name bindings for an entity.
   *
   * Used by the raw-SQL batch INSERT/UPDATE paths, which must READ instance
   * values by property key but EMIT the DB column name (NamingStrategy- and
   * @Column({ name })-aware) as the SQL identifier.
   */
  getColumnBindings(entityClass: ClazzType<any>): {
    prop: string;
    column: string;
  }[] {
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const bindings = columns.map((c) => ({
      prop: c.propertyKey ?? c.name,
      column: c.name ?? c.propertyKey!,
    }));
    for (const field of this.foreignKeyFields(entityClass)) {
      // A column several relations hold is bound once.
      if (field.declared || bindings.some((b) => b.column === field.column)) continue;
      bindings.push({ prop: field.property, column: field.column });
    }
    return bindings;
  }

  /**
   * Resolve a single property key to its DB column name (NamingStrategy- and
   * @Column({ name })-aware). Falls back to the property key when unknown.
   */
  resolveColumnName(entityClass: ClazzType<any>, prop: string): string {
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const match = columns.find((c) => (c.propertyKey ?? c.name) === prop);
    if (match) return match.name ?? prop;
    const field = this.foreignKeyFields(entityClass).find((f) => f.property === prop);
    return field?.column ?? prop;
  }

  /**
   * Whether the database generates every primary key column
   * (auto-increment).
   *
   * When true, a present key reliably means the row already exists: the
   * value can only have come from the database. A key the application
   * chooses — a natural or composite key (@PrimaryColumn), or a uuid the
   * ORM generates on the client and the caller may set itself — is present
   * on a brand-new entity too, so its presence says nothing about the row;
   * see {@link rowExistsForChosenKey}.
   *
   * Returns false for keyless entities (no PK columns).
   */
  hasDatabaseGeneratedPk(entityClass: ClazzType<any>): boolean {
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const pkColumns = columns.filter((c) => c.options?.primary);
    if (pkColumns.length === 0) return false;
    return pkColumns.every((c) => c.options?.autoIncrement === true);
  }

  /**
   * Whether a row with the instance's key exists, for a key the application
   * chooses. `save()` updates such a row and inserts otherwise, so the flush
   * asks first to report and announce the write it is about to make.
   * False when the key is incomplete or the database generates it.
   */
  async rowExistsForChosenKey(
    txEm: EntityManager,
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    pkColumns: string[],
  ): Promise<boolean> {
    if (pkColumns.length === 0 || this.hasDatabaseGeneratedPk(entityClass)) return false;
    const complete = pkColumns.every(
      (pk) => instance[pk] !== undefined && instance[pk] !== null,
    );
    if (!complete) return false;
    const where = this.buildPkWhere(instance, pkColumns) as any;
    if (!isTpcPolymorphicRoot(this.inheritance, entityClass)) {
      return txEm.exists(entityClass, where, true);
    }
    return !!(await this.ownRow(txEm, entityClass, { where, select: pkColumns, withDeleted: true } as any));
  }

  /**
   * The row of `entityClass` itself that `option` finds. A read of a
   * TABLE_PER_CLASS root spans the tables of its subclasses, where another
   * row can have the same key.
   */
  async ownRow(
    em: EntityManager,
    entityClass: ClazzType<any>,
    option: FindOption<any>,
  ): Promise<EntityInstance | null> {
    if (!isTpcPolymorphicRoot(this.inheritance, entityClass)) return em.findOne(entityClass, option);
    return (await this.ownRows(em, entityClass, option))[0] ?? null;
  }

  /** The rows `option` finds that are of `entityClass` itself, see {@link ownRow}. */
  async ownRows(
    em: EntityManager,
    entityClass: ClazzType<any>,
    option: FindOption<any>,
  ): Promise<EntityInstance[]> {
    const rows = (await em.find(entityClass, option)) as EntityInstance[];
    if (!isTpcPolymorphicRoot(this.inheritance, entityClass)) return rows;
    return rows.filter((row) => rowClassOf(entityClass, row) === entityClass);
  }

  /**
   * The class whose keys tell `row`, given for `entity`, from other rows: its
   * own class in a TABLE_PER_CLASS hierarchy, where each class has keys of
   * its own, else the root of its hierarchy.
   */
  keySpaceOf(entity: ClazzType<any>, row: EntityInstance): ClazzType<any> {
    return this.resolveIdentityKeyClass(rowClassOf(entity, row));
  }

  /**
   * Whether a write on `entity` by criteria can reach the row of `entry`: one
   * of its own, or one of a subclass when `entity` is the root of its
   * hierarchy. A class between the two is written alone. A write of `ownRow`,
   * the row of one instance, leaves out the subclass rows of a
   * TABLE_PER_CLASS root, which have keys of their own.
   */
  coveredBy(entity: ClazzType<any>, entry: TrackedEntry, ownRow = false): boolean {
    if (entry.entity === entity) return true;
    if (!this.inheritance.isRootEntity(entity) || rowClassOf(entity, entry.instance) === entity) return false;
    return !ownRow || !isTpcPolymorphicRoot(this.inheritance, entity);
  }

  /**
   * `named`, values stated by the properties of `entity`, by those instances
   * of its subclass `rowClass` hold them under. The names differ when the
   * subclass declares a join column as a property of its own.
   */
  asHeldBy(entity: ClazzType<any>, rowClass: ClazzType<any>, named: ColumnValueMap): ColumnValueMap {
    if (rowClass === entity) return named;
    const own = this.foreignKeyFields(rowClass);
    const held = { ...named };
    for (const { relation, column, property } of this.foreignKeyFields(entity)) {
      if (!(property in named)) continue;
      const name = own.find((f) => f.relation === relation && f.column === column)?.property;
      if (!name || name === property) continue;
      const convert = this.keyConversion(entity, property, rowClass, name);
      delete held[property];
      held[name] = convert ? convert(named[property]) : named[property];
    }
    return held;
  }

  /**
   * Resolve the class whose NAME keys an entity in the identity map.
   *
   * The instance's concrete constructor is preferred over the class the
   * caller queried with — a polymorphic (root-class) query hydrates subclass
   * instances, and the key must be the same regardless of which side computed
   * it. On top of that:
   *
   * - SINGLE_TABLE / JOINED hierarchies share one PK space (one table / a
   *   shared root table), so the ROOT class keys the whole hierarchy — the
   *   same row loaded via the root and via the subclass is one identity.
   * - TABLE_PER_CLASS has an independent PK sequence per concrete table, so
   *   the concrete class keys it (root-keying would collide sibling rows).
   */
  resolveIdentityKeyClass(
    entityClass: ClazzType<any>,
    instance?: EntityInstance,
  ): ClazzType<any> {
    let cls = entityClass;
    const ctor = instance?.constructor;
    if (typeof ctor === "function" && ctor !== Object) {
      cls = ctor as ClazzType<any>;
    }
    const strategy = this.inheritance.getStrategy(cls);
    if (strategy === "SINGLE_TABLE" || strategy === "JOINED") {
      return this.inheritance.getRoot(cls) ?? cls;
    }
    return cls;
  }

  /**
   * Build a unique identity key for an entity instance based on class name + PK values.
   * Throws if any PK column is null/undefined.
   *
   * The keying class is resolved via {@link resolveIdentityKeyClass}, so an
   * STI/TPT row is keyed identically whether it was looked up through the
   * hierarchy root or tracked from its concrete `instance.constructor`.
   *
   * When rows differ per tenant the key is prefixed with the tenant (e.g.
   * `"acme|User:id=1"`) so that the same PK value belonging to different
   * tenants cannot collide in the Identity Map — see {@link tenantKeying}.
   * Under `"tenant_column"` the prefix is read from the instance's tenant
   * column value when available, falling back to the current
   * `MetadataContext` tenant; under the schema strategies it is the current
   * tenant. `@NonTenantEntity` classes are unprefixed.
   */
  buildIdentityKey(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    pkColumns: string[],
  ): string {
    for (const pk of pkColumns) {
      const value = instance[pk];
      if (value === undefined || value === null) {
        // Code PRIMARY_KEY_NOT_FOUND — callers that swallow "no usable PK"
        // (merge, detachByPk, identity-map probes) match on it, not on the
        // message.
        throw new OrmError(
          OrmErrorCode.PRIMARY_KEY_NOT_FOUND,
          `Cannot track instance of "${entityClass.name}": PK column "${pk}" is ${value}. ` +
          `Only persisted entities with assigned PK values can be tracked. ` +
          `Use save() to queue new entities for insertion instead.`,
        );
      }
    }
    return this.resolveTenantPrefixFromInstance(entityClass, instance) + this.rowKey(entityClass, instance, pkColumns);
  }

  /**
   * The class whose keys tell the row from others, and its key, under the
   * schema of the current tenant where each tenant has its own. Equal for one
   * row in whatever form the key is held, and different for two rows.
   * Undefined for an incomplete key.
   */
  rowKeyOf(entityClass: ClazzType<any>, row: EntityInstance): string | undefined {
    const { pkColumns } = this.getColumnInfo(entityClass);
    if (pkColumns.length === 0 || pkColumns.some((pk) => row[pk] === undefined || row[pk] === null)) return undefined;
    const schema = this.tenantKeying(entityClass) === "schema" ? this.schemaTenantPrefix() : "";
    return schema + this.rowKey(entityClass, row, pkColumns);
  }

  /**
   * Refuses a tracked entity whose primary key `row` no longer holds. Writing
   * it would change the row that has the new key, or insert one, and leave
   * the row the entity was loaded from as it is.
   */
  assertKeepsKey(entry: TrackedEntry, row: EntityInstance = this.keyView(entry)): void {
    const { entity, snapshot, pkColumns } = entry;
    const keeps = pkColumns.every((pk) => {
      const [now, tracked] = [row[pk], snapshot[pk]];
      if (now === tracked) return true;
      if (now === undefined || now === null) return false;
      return sameKeyValue(now, tracked) || this.keyText(entity, pk, now) === this.keyText(entity, pk, tracked);
    });
    if (keeps) return;
    const keyOf = (held: ColumnValueMap): string =>
      renderCriteria(Object.fromEntries(pkColumns.map((pk) => [pk, held[pk] ?? null])));
    throw new InvalidQueryError(
      `The primary key of a tracked "${entity.name}" was changed from ${keyOf(snapshot)} to ${keyOf(row)}. ` +
      `The buffer writes an entity to the row it was loaded from.`,
      `Set the key back. To give the row another key, call updateMany() ` +
      `with the old key in "where" and the new one in "set". To store a copy of it, ` +
      (this.hasDatabaseGeneratedPk(entity)
        ? `clear the key and persist() the entity.`
        : `detach() the entity before you persist() it under the new key.`),
    );
  }

  /** The instance of `entry`, with the parts of its key that a relation decides. */
  private keyView({ entity, instance, pkColumns }: TrackedEntry): EntityInstance {
    const relational = this.foreignKeyFields(entity).some((field) => pkColumns.includes(field.property));
    return relational ? this.foreignKeyView(instance, entity) : instance;
  }

  private rowKey(entityClass: ClazzType<any>, row: EntityInstance, pkColumns: readonly string[]): string {
    const parts = pkColumns.map((pk) => {
      const text = this.keyText(entityClass, pk, row[pk]);
      // Several parts: a separator inside one must not read as the next.
      return `${pk}=${pkColumns.length > 1 ? text.replace(/[\\,=]/g, "\\$&") : text}`;
    });
    return `${this.classLabel(this.keySpaceOf(entityClass, row))}:${parts.join(",")}`;
  }

  /**
   * A key value as text. `String()` drops the milliseconds of a Date, and
   * gives any two objects, and two binary keys that are no valid text, the
   * same.
   */
  private keyText(entityClass: ClazzType<any>, property: string, value: unknown): string {
    if (typeof value !== "object" || value === null) return String(value);
    const column = columnsOf(entityClass).find((col) => (col.propertyKey ?? col.name) === property);
    const stored = column ? storedKeyValue(column, value) : value;
    if (typeof stored !== "object" || stored === null) return String(stored);
    if (stored instanceof Date) return Number.isNaN(stored.getTime()) ? String(stored) : stored.toISOString();
    return bytesOf(stored)?.toString("hex") ?? JSON.stringify(stored);
  }

  /** The name of a class in identity keys. Another class of that name, from another module, gets a number. */
  classLabel(cls: ClazzType<any>): string {
    let named = this.classesByName.get(cls.name);
    if (!named) this.classesByName.set(cls.name, (named = []));
    const at = named.includes(cls) ? named.indexOf(cls) : named.push(cls) - 1;
    return at === 0 ? cls.name : `${cls.name}#${at + 1}`;
  }

  /** An object with the key `pk` names, given as the value of the only key column or by property. */
  keyProbe(entityClass: ClazzType<any>, pk: any): EntityInstance {
    const { pkColumns } = this.getColumnInfo(entityClass);
    const probe = new (entityClass as any)();
    const byProperty = typeof pk === "object" && pk !== null && (pkColumns.length > 1 || pkColumns[0] in pk);
    if (!byProperty) {
      if (pkColumns.length === 1) probe[pkColumns[0]] = pk;
      return probe;
    }
    return Object.assign(probe, pk);
  }

  /** Whether a loaded row lacks columns, as a relation read with a `select` of its own does. */
  isPartial(entityClass: ClazzType<any>, row: EntityInstance): boolean {
    return columnsOf(rowClassOf(entityClass, row)).some((col) => row[col.propertyKey ?? col.name] === undefined);
  }

  /** Whether the row of `instance` was soft-deleted when it was read. */
  isSoftDeleted(instance: EntityInstance): boolean {
    const property = this.resolveTokenPropertyKey(instance.constructor as ClazzType<any>, DELETED_AT_TOKEN);
    return property !== null && (instance[property] ?? null) !== null;
  }

  /**
   * How a row of `entityClass` is told apart per tenant, which decides
   * whether its identity key names the tenant:
   *
   * - `"column"` — `tenant_column`: one table holds every tenant's rows,
   *   told apart by the tenant column.
   * - `"schema"` — `search_path` / `schema_qualified` on PostgreSQL: each
   *   tenant reads its own schema, so one PK value names a different row per
   *   tenant while one EntityManager (and buffer) serves them all.
   * - `null` — rows are shared: a `@NonTenantEntity`, a table pinned to a
   *   schema, another strategy, or the schema strategies on MySQL / SQLite,
   *   where they do not change which table a query reads.
   */
  private tenantKeying(entityClass: ClazzType<any>): "column" | "schema" | null {
    if (isNonTenantEntity(entityClass)) return null;
    if ((this.ctx.em.getTenantColumnConfig?.() ?? null) !== null) return "column";
    return hasTablePerTenant(this.tenantTables, entityClass) ? "schema" : null;
  }

  /** The tenant column of `entityClass`, or null when its rows have none. */
  private tenantFieldOf(entityClass: ClazzType<any>): TenantField | null {
    if (this.tenantKeying(entityClass) !== "column") return null;
    const columns: ColumnMetadata[] = Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    return tenantFieldOf(entityClass, columns, this.ctx.em.getTenantColumnConfig!()!.name);
  }

  /**
   * Whether `field` is the tenant column and clearing its relation leaves the
   * column alone. Outside the tenant scope, a relation on that column alone
   * clears it, as in save().
   */
  private keepsTenant(entityClass: ClazzType<any>, field: ForeignKeyField, instance: EntityInstance): boolean {
    if (field.column !== this.tenantFieldOf(entityClass)?.column) return false;
    if (field.keyColumns) return true;
    const context = this.getTrackedEntry(instance)?.context ?? MetadataContext.capture();
    return context !== null && !context.unscoped && context.tenantId !== "public";
  }

  /**
   * The tenant context whose row a tracked instance of `entityClass` is, for
   * the flush that writes it: the one it is read in now.
   *
   * Null leaves the write to the context of the flush. That holds for a
   * shared row, which is the same one for every tenant, and under
   * `tenant_column` for a row read outside any one tenant: it says itself
   * which tenant it belongs to.
   */
  trackedContext(entityClass: ClazzType<any>): TenantContext {
    const keying = this.tenantKeying(entityClass);
    if (keying === null) return null;
    const context = this.readContext(entityClass);
    return keying === "column" && context?.tenantId === "public" ? null : context;
  }

  /**
   * The tenant context a row of `entityClass` read now comes from, for the
   * lazy loads of its relations.
   */
  readContext(entityClass: ClazzType<any>): TenantContext {
    return readContext(this.tenantTables, entityClass);
  }

  /**
   * The tenant context a row queued now is inserted or deleted in. Under
   * `tenant_column` a row needs a tenant, so one queued outside any takes
   * that of the flush.
   */
  queuedContext(): TenantContext {
    const context = MetadataContext.capture();
    const needsTenant = (this.ctx.em.getTenantColumnConfig?.() ?? null) !== null;
    return needsTenant && context?.tenantId === "public" ? null : context;
  }

  /**
   * Whether a write by criteria in the current tenant context can reach the
   * row of `entry`. The same key, or any other value, names a row in each
   * tenant's schema, and the tenant column narrows the criteria.
   */
  inCurrentTenant(entry: TrackedEntry): boolean {
    const keying = this.tenantKeying(entry.entity);
    if (keying === null) return true;
    const tenant = MetadataContext.getCurrentTenant();
    if (keying === "schema") return (entry.context?.tenantId ?? tenant) === tenant;
    if (MetadataContext.isUnscoped() || tenant === "public") return true;
    return inTenantOf(entry, () => this.resolveTenantPrefixFromInstance(entry.entity, entry.instance)) === `${tenant}|`;
  }

  /**
   * The schema the active context reads `entityClass` in, by its tenant:
   * undefined when every tenant reads the same table.
   */
  tenantSchemaOf(entityClass: ClazzType<any>): string | undefined {
    return this.tenantKeying(entityClass) === "schema" ? MetadataContext.getCurrentTenant() : undefined;
  }

  /**
   * The `"<tenant>|"` prefix under the schema strategies: the current tenant,
   * or "" in the default (`"public"`) context, which reads the default schema
   * with or without an explicit `run("public", ...)`.
   */
  private schemaTenantPrefix(): string {
    const tenant = MetadataContext.getCurrentTenant();
    return tenant === "public" ? "" : `${tenant}|`;
  }

  /**
   * Compute the `"<tenant>|"` key prefix for an entity instance.
   *
   * Returns "" when rows of the entity are shared (see {@link tenantKeying}).
   * Under `tenant_column`, uses the instance's own tenant column value when
   * populated (so `runUnscoped()` loads from multiple tenants stay distinct)
   * and falls back to the current `MetadataContext` tenant otherwise.
   */
  private resolveTenantPrefixFromInstance(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
  ): string {
    const keying = this.tenantKeying(entityClass);
    if (keying === null) return "";
    if (keying === "schema") return this.schemaTenantPrefix();
    const { column, property } = this.tenantFieldOf(entityClass)!;

    const raw = instance[column] ?? instance[property];
    if (raw !== undefined && raw !== null && typeof raw !== "object") {
      return `${String(raw)}|`;
    }
    return `${MetadataContext.getCurrentTenant()}|`;
  }

  /**
   * Compute the `"<tenant>|"` key prefix for a context-only lookup (no
   * instance available yet — e.g. first-level cache probing).
   *
   * Returns `null` when the cache should be skipped entirely: under
   * `runUnscoped()` a single lookup might resolve to any tenant, so reusing
   * a cached reference would be unsafe.
   */
  private resolveTenantPrefixFromContext(
    entityClass: ClazzType<any>,
  ): string | null {
    const keying = this.tenantKeying(entityClass);
    if (keying === null) return "";
    if (keying === "schema") return this.schemaTenantPrefix();
    if (MetadataContext.isUnscoped()) return null;
    return `${MetadataContext.getCurrentTenant()}|`;
  }

  /**
   * Build a WHERE clause from PK columns of a tracked entry.
   */
  buildPkWhere(instance: EntityInstance, pkColumns: string[]): ColumnValueMap {
    const where: ColumnValueMap = {};
    for (const pk of pkColumns) {
      where[pk] = instance[pk];
    }
    return where;
  }

  /**
   * Get the PK value(s) of an entity instance.
   * Returns scalar for single-column PK, object for composite PK.
   */
  getParentPkValue(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
  ): any {
    const { pkColumns } = this.getColumnInfo(entityClass);
    if (pkColumns.length === 1) return instance[pkColumns[0]];
    const pk: ColumnValueMap = {};
    for (const col of pkColumns) pk[col] = instance[col];
    return pk;
  }

  /**
   * For a OneToMany whose rows hold a key of `entityClass` over several
   * columns: each child property that holds one column of it, with the
   * parent property it comes from. Undefined for any other OneToMany.
   */
  oneToManyKeyParts(
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
  ): OneToManyKeyPart[] | undefined {
    const owner = this.relations
      .resolveManyToOneMetadata(ChildEntity)
      .find((m) => m.columnName === mappedBy);
    if (!owner || !isCompositeJoin(owner)) return undefined;
    return this.relations.resolveJoinColumnPairs(owner, entityClass)?.map((pair) => {
      const childProperty = this.relations.joinColumnProperty(ChildEntity, pair.joinColumn);
      const parentProperty = pair.referenced.propertyKey ?? pair.referenced.name;
      const convert = this.keyConversion(entityClass, parentProperty, ChildEntity, childProperty);
      return { childProperty, parentProperty, convert };
    });
  }

  /**
   * The values of `instance` the rows of its OneToMany hold, by the child
   * property holding each (see {@link oneToManyKeyParts}). Undefined when a
   * part is missing, so no child can reference the parent yet.
   */
  oneToManyCompositeKey(
    instance: EntityInstance,
    parts: readonly OneToManyKeyPart[],
  ): ColumnValueMap | undefined {
    const key: ColumnValueMap = {};
    for (const { childProperty, parentProperty, convert } of parts) {
      const value = instance[parentProperty];
      if (value === undefined || value === null) return undefined;
      key[childProperty] = convert ? convert(value) : value;
    }
    return key;
  }

  /**
   * {@link oneToManyCompositeKey} for a write that assigns it to child rows:
   * a parent without one of the values would give every child a NULL key
   * column, so that is refused.
   */
  requireOneToManyCompositeKey(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    parts: readonly OneToManyKeyPart[],
    relation: string,
  ): ColumnValueMap {
    const key = this.oneToManyCompositeKey(instance, parts);
    if (key) return key;
    const missing = parts.find(({ parentProperty }) => instance[parentProperty] == null)!.parentProperty;
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `Cannot cascade ${entityClass.name}.${relation}: its rows reference ${entityClass.name}.${missing}, which the ${entityClass.name} being flushed does not state.`,
      `Set "${missing}" on the ${entityClass.name}.`,
    );
  }

  /**
   * The parent property the rows of a OneToMany hold in their join column,
   * when it is not the primary key: the column the owning `@ManyToOne`
   * (`mappedBy` on `ChildEntity`) references. Undefined for the primary key.
   */
  oneToManyReferencedProperty(
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
  ): string | undefined {
    const owner = this.relations
      .resolveManyToOneMetadata(ChildEntity)
      .find((m) => m.columnName === mappedBy);
    if (!owner?.references) return undefined;
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const column = referencedColumnIn(columns, owner.references);
    if (!column || column.options?.primary) return undefined;
    return column.propertyKey ?? column.name;
  }

  /**
   * The value of `instance` that the rows of its OneToMany hold in their
   * join column: the referenced column's value (see
   * {@link oneToManyReferencedProperty}), otherwise the primary key. It is
   * the value the database holds; {@link carriedKey} puts it in the form of a
   * child's property.
   */
  oneToManyParentKey(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
  ): any {
    const property = this.oneToManyReferencedProperty(entityClass, ChildEntity, mappedBy);
    if (!property) return this.storedPkValue(instance, entityClass);
    const column = columnsOf(entityClass).find((col) => (col.propertyKey ?? col.name) === property);
    return column ? storedKeyValue(column, instance[property]) : instance[property];
  }

  /**
   * {@link oneToManyParentKey} for a write that assigns it to child rows:
   * a parent without the referenced value would give every child a NULL
   * key, so that is refused.
   */
  requireOneToManyParentKey(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    ChildEntity: ClazzType<any>,
    mappedBy: string,
    relation: string,
  ): any {
    const value = this.oneToManyParentKey(instance, entityClass, ChildEntity, mappedBy);
    if (value === undefined || value === null) {
      const property = this.oneToManyReferencedProperty(entityClass, ChildEntity, mappedBy);
      const referenced = property ?? this.getColumnInfo(entityClass).pkColumns[0];
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `Cannot cascade ${entityClass.name}.${relation}: its rows reference ${entityClass.name}.${referenced}, which the ${entityClass.name} being flushed does not state.`,
        `Set "${referenced}" on the ${entityClass.name}.`,
      );
    }
    return value;
  }

  /**
   * Extract only column values from an instance (no relation properties).
   * This ensures CascadeHandler in em.save() won't fire — WriteBuffer
   * handles cascade directly.
   *
   * The copy keeps the instance's prototype: save() runs lifecycle hooks
   * (`@BeforeInsert`, defineEntity `hooks`) as methods of the object it is
   * given, and a plain object has none.
   */
  extractColumnData(
    instance: EntityInstance,
    columnNames: string[],
  ): ColumnValueMap {
    const data: ColumnValueMap = Object.create(Object.getPrototypeOf(instance));
    for (const col of columnNames) {
      if (instance[col] !== undefined) data[col] = instance[col];
    }
    return data;
  }

  /**
   * {@link extractColumnData} for a row that exists and was last seen with the
   * values of `stored`: `save()` gets the whole entity and writes the columns
   * that differ from them.
   */
  extractChangedData(
    entityClass: ClazzType<any>,
    instance: EntityInstance,
    columnNames: string[],
    stored: ColumnValueMap,
  ): ColumnValueMap {
    const data = this.extractColumnData(instance, columnNames);
    const properties = new Map(this.getColumnBindings(entityClass).map(({ column, prop }) => [column, prop]));
    writeOnlyChanges(data, (column, value) => {
      const property = properties.get(column);
      return property !== undefined && deepEquals(value, stored[property]);
    });
    return data;
  }

  /** The properties a read fills in and no write does: the `@ComputedColumn`s. */
  computedProperties(instance: EntityInstance): string[] {
    return declaredComputedColumns(instance.constructor as ClazzType<any>).map((col) => col.propertyKey);
  }

  /** Copies the values `save()` read back onto the instance it wrote. */
  copySaved(instance: EntityInstance, saved: EntityInstance | null | undefined, columnNames: string[]): void {
    if (!saved) return;
    for (const property of [...columnNames, ...this.computedProperties(instance)]) {
      if (saved[property] !== undefined) instance[property] = saved[property];
    }
  }

  /**
   * Get the @Version PROPERTY key for an entity class, or null if none.
   *
   * The token metadata holds the propertyKey as decorated, but
   * `applyNamingStrategyToEntities` rewrites it to the DB column name (e.g.
   * "row_version") for the SQL builders. Buffer code reads/writes INSTANCE
   * fields, so the value is mapped back to the property key here — otherwise
   * `instance["row_version"]` misses and the @Version fallback increment /
   * timestamp write lands on a stray property.
   */
  getVersionColumn(entityClass: ClazzType<any>): string | null {
    return this.resolveTokenPropertyKey(entityClass, VERSION_TOKEN);
  }

  /**
   * Get the @CreateTimestamp PROPERTY key for an entity class, or null if
   * none. See {@link getVersionColumn} for the NamingStrategy mapping.
   */
  getCreateTimestampColumn(entityClass: ClazzType<any>): string | null {
    return this.resolveTokenPropertyKey(entityClass, CREATE_TIMESTAMP_TOKEN);
  }

  /**
   * Get the @UpdateTimestamp PROPERTY key for an entity class, or null if
   * none. See {@link getVersionColumn} for the NamingStrategy mapping.
   */
  getUpdateTimestampColumn(entityClass: ClazzType<any>): string | null {
    return this.resolveTokenPropertyKey(entityClass, UPDATE_TIMESTAMP_TOKEN);
  }

  /**
   * Resolve a version/timestamp token value to the entity's property key.
   * The token holds either the propertyKey (no naming strategy / no rename)
   * or the DB column name (rewritten by `applyNamingStrategyToEntities` and
   * by explicit `@Column({ name })`). Property-key matches take precedence
   * over DB-name matches so a sibling column whose DB name shadows another
   * property cannot misroute the lookup.
   */
  private resolveTokenPropertyKey(
    entityClass: ClazzType<any>,
    token: symbol,
  ): string | null {
    const value = Reflect.getMetadata(token, entityClass) as string | undefined;
    if (!value) return null;
    const columns: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entityClass.prototype) ?? [];
    const byProp = columns.find((c) => c.propertyKey === value);
    if (byProp) return byProp.propertyKey!;
    const byName = columns.find((c) => c.name === value);
    return byName?.propertyKey ?? value;
  }

  /**
   * Whether the row of a tracked entity matches a simple WHERE clause. The
   * row is compared as last read or written: the instance may hold a change
   * that no flush wrote. Undefined when only the database can tell, such as
   * for text that differs in case, which a MySQL collation takes for equal.
   *
   * Only meaningful for a plain equality map — guard with
   * {@link isPureEqualityWhere} before calling for a WHERE that may contain
   * operator objects or AND/OR/NOT combinators.
   */
  matchesWhere(
    entry: Pick<TrackedEntry, "instance" | "snapshot">,
    where: ColumnValueMap,
  ): boolean | undefined {
    let known = true;
    for (const [property, value] of Object.entries(where)) {
      const held = property in entry.snapshot ? entry.snapshot[property] : entry.instance[property];
      const same = this.sameInDatabase(held, value);
      if (same === false) return false;
      if (same === undefined) known = false;
    }
    return known ? true : undefined;
  }

  /** Whether the database takes a value a row holds for the operand of an equality. */
  private sameInDatabase(held: unknown, operand: unknown): boolean | undefined {
    // Also a column a reference has not loaded: its row is read before it is used.
    if (held === undefined || held === null || operand === null) return (held ?? null) === operand && held !== undefined;
    if (sameKeyValue(held, operand)) return true;
    if (typeof held === "object") return undefined;
    if (typeof held === "string" && typeof operand === "string") {
      if (this.ctx.isPostgres()) return false;
      const collated = held.trimEnd().localeCompare(operand.trimEnd(), undefined, { sensitivity: "base" }) === 0;
      return collated ? undefined : false;
    }
    // A decimal or bigint a driver gives as text, or a boolean it gives as a number.
    if (Number(held) === Number(operand)) return true;
    return typeof held === typeof operand ? false : undefined;
  }

  /**
   * True iff `where` is a plain `{ col: scalar }` equality map that
   * {@link matchesWhere} can evaluate exactly against an in-memory instance —
   * no operator objects (`{ gte: 18 }`), arrays, or AND/OR/NOT combinators.
   *
   * Used to decide, after a bulk UPDATE/DELETE, whether the in-memory identity
   * map can be synced precisely or must be conservatively invalidated (an
   * operator WHERE is resolved by the database, and reproducing its exact row
   * selection in memory risks diverging from the real result).
   */
  isPureEqualityWhere(where: ColumnValueMap): boolean {
    for (const [key, val] of Object.entries(where)) {
      if (key === "OR" || key === "AND" || key === "NOT") return false;
      if (!this.isComparableScalar(val)) return false;
    }
    return true;
  }

  /**
   * True iff every SET value is a plain scalar safe to assign onto an in-memory
   * instance — excludes raw `Sql` expressions and other objects whose resulting
   * value is only known after the database evaluates them.
   */
  isPlainSetData(set: ColumnValueMap): boolean {
    for (const val of Object.values(set)) {
      if (val === null || val === undefined) continue;
      const t = typeof val;
      if (t === "string" || t === "number" || t === "boolean" || t === "bigint") continue;
      if (val instanceof Date) continue;
      return false;
    }
    return true;
  }

  private isComparableScalar(val: unknown): boolean {
    if (val === null) return true;
    const t = typeof val;
    return t === "string" || t === "number" || t === "boolean" || t === "bigint";
  }

  /**
   * Remove a tracked instance from the identity map, tracked entries, and state
   * map.
   */
  detachTracked(
    instance: EntityInstance,
    trackedEntries: Map<EntityInstance, TrackedEntry>,
  ): void {
    const entry = trackedEntries.get(instance);
    if (entry) {
      this.forgetKey(entry);
      trackedEntries.delete(instance);
    }
    this.stateMap.delete(instance);
  }

  /**
   * Check whether a FindOption is a simple PK-only equality lookup
   * eligible for first-level cache (Identity Map hit → skip DB).
   *
   * Returns the identity map key if eligible, or null otherwise.
   */
  tryBuildCacheKey<T>(
    entityClass: ClazzType<T>,
    option: FindOption<T>,
  ): string | null {
    if (
      requestedRelationNames(option.relations)?.length ||
      (option.withCount && Object.keys(option.withCount).length > 0) ||
      option.select ||
      option.orderBy ||
      option.limit != null ||
      option.skip != null ||
      option.take != null ||
      option.groupBy?.length ||
      option.having?.length ||
      option.lock ||
      option.distinct ||
      option.useMaster ||
      option.withDeleted ||
      option.onlyDeleted ||
      option.withoutTenantScope ||
      option.timeout != null
    ) {
      return null;
    }

    const where = option.where;
    if (!where || Array.isArray(where)) return null;

    const whereObj = where as Record<string, unknown>;
    if (whereObj.OR || whereObj.AND || whereObj.NOT) return null;

    const { pkColumns } = this.getColumnInfo(entityClass);
    if (pkColumns.length === 0) return null;

    const whereKeys = Object.keys(whereObj);
    if (whereKeys.length !== pkColumns.length) return null;
    if (!pkColumns.every((pk) => whereKeys.includes(pk))) return null;

    for (const pk of pkColumns) {
      if (!this.isLiteralScalar(whereObj[pk])) return null;
    }

    // Skip first-level cache entirely in unscoped mode — a PK lookup may
    // resolve to a different tenant than the one whose entry is cached.
    const tenantPrefix = this.resolveTenantPrefixFromContext(entityClass);
    if (tenantPrefix === null) return null;

    // Keyed by the same class buildIdentityKey uses (STI/TPT root), so a
    // root-class cache probe hits an entry tracked from a subclass instance.
    // The caller must still `instanceof`-guard the hit — a root-keyed entry
    // may be a different subtype than the one being queried.
    return tenantPrefix + this.rowKey(entityClass, whereObj, pkColumns);
  }

  private isLiteralScalar(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    const t = typeof value;
    if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return true;
    if (value instanceof Date) return true;
    return false;
  }
}
