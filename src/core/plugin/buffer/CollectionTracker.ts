/* eslint-disable @typescript-eslint/no-explicit-any */
import { columnsOf } from "../../relationKeys";
import { ClazzType } from "../../../utils";
import { ONE_TO_MANY_TOKEN, OneToManyMetadata } from "../../../decorators/OneToMany";
import { MANY_TO_MANY_TOKEN, JoinTableOption, ManyToManyMetadata } from "../../../decorators/ManyToMany";
import { MANY_TO_ONE_TOKEN } from "../../../decorators/ManyToOne";
import { RELATION_COLUMN_TOKEN, RelationColumnMetadata } from "../../../decorators/RelationColumn";
import { COLUMN_TOKEN } from "../../../decorators/Column";
import { isLazyProxy } from "../../LazyLoader";

/**
 * Snapshot of a collection (O2M or M2M array) at track() time, or of the
 * row on the inverse side of an O2O (a set of at most one).
 */
export interface CollectionSnapshot {
  propertyKey: string;
  relationType: "oneToMany" | "manyToMany" | "oneToOne";
  originalItems: Set<any>;
  relatedEntity: ClazzType<any>;
  /** M2M only — the join table, as this side sees it (see {@link joinTableOf}) */
  joinTable?: JoinTableOption;
  /** O2M only — FK column on child entity */
  fkColumn?: string;
  /** O2M mappedBy value; for an O2O, the owning relation of the related entity */
  mappedBy?: string;
  /** O2M cascade options */
  cascade?: any;
  /** The collection was never loaded: the rows it has in the database are not known. */
  unloaded?: boolean;
}

/**
 * The inverse side of a `@OneToOne`: the related row holds the key.
 */
export interface CounterpartRelation {
  /** The relation property on the inverse side (`user.avatar`). */
  property: string;
  /** The owning relation of the related entity (`avatar.user`). */
  relation: string;
  relatedEntity: ClazzType<any>;
  cascade?: any;
}

/**
 * Diff between the current collection state and the snapshot.
 */
export interface CollectionDiff {
  added: any[];
  removed: any[];
  snapshot: CollectionSnapshot;
}

/**
 * Read a relation property's LOADED value without ever triggering a lazy
 * load. Returns `undefined` for: an absent property, an accessor-based lazy
 * proxy (own get/set descriptor), an in-flight load Promise, a LazyLoader
 * proxy object, and scalar values (a legacy relation property holding a raw
 * FK is not a loaded relation).
 */
export function readLoadedRelationValue(instance: any, propertyKey: string): any {
  if (instance === null || typeof instance !== "object") return undefined;
  const desc = Object.getOwnPropertyDescriptor(instance, propertyKey);
  if (!desc || !("value" in desc)) return undefined;
  const val = desc.value;
  if (val === null || typeof val !== "object") return undefined;
  if (val instanceof Date) return undefined;
  if (typeof (val as { then?: unknown }).then === "function") return undefined;
  if (isLazyProxy(val)) return undefined;
  return val;
}

/**
 * The join table of a `@ManyToMany` as the side that declares `rel` sees it:
 * `joinColumn` holds the key of that side and `inverseJoinColumn` the key of
 * the related entity. The inverse side reads it from the relation its
 * `mappedBy` names. Undefined when neither side declares one.
 */
export function joinTableOf(rel: ManyToManyMetadata<any>): JoinTableOption | undefined {
  if (rel.joinTable || !rel.mappedBy) return rel.joinTable;
  const others: ManyToManyMetadata<any>[] =
    Reflect.getMetadata(MANY_TO_MANY_TOKEN, rel.getRelatedEntity()) ?? [];
  const owning = others.find((other) => other.propertyKey === rel.mappedBy)?.joinTable;
  return (
    owning && {
      name: owning.name,
      joinColumn: owning.inverseJoinColumn,
      inverseJoinColumn: owning.joinColumn,
    }
  );
}

/**
 * Capture snapshots of all O2M and M2M collections on an entity, the inverse
 * side of an M2M included.
 *
 * Reads via {@link readLoadedRelationValue} — an unloaded lazy proxy must not
 * be fired here (e.g. re-tracking an instance whose proxies were injected by
 * an earlier track); only genuinely loaded arrays get a baseline.
 *
 * Each of `counterparts` always gets one, empty while the relation is not
 * loaded: a row assigned to it then is a change.
 */
export function snapshotCollections(
  instance: any,
  entityClass: ClazzType<any>,
  counterparts: readonly CounterpartRelation[] = [],
): CollectionSnapshot[] {
  const snapshots = loadedCollections(instance, entityClass);
  for (const rel of counterparts) {
    snapshots.push(counterpartSnapshot(rel, readLoadedRelationValue(instance, rel.property)));
  }
  return snapshots;
}

/**
 * The collections of a tracked `instance` that hold rows but have none of
 * its `baselines`: an array was assigned to a relation that was never
 * loaded. What such a relation holds in the database is not known, so the
 * rows are added to it and none is taken out, as `save()` does.
 */
export function assignedCollections(
  instance: any,
  entityClass: ClazzType<any>,
  baselines: readonly CollectionSnapshot[] = [],
): CollectionDiff[] {
  const known = new Set(baselines.map((snapshot) => snapshot.propertyKey));
  return loadedCollections(instance, entityClass, known)
    .filter((snapshot) => snapshot.originalItems.size > 0)
    .map(({ originalItems, ...snapshot }) => ({
      added: [...originalItems],
      removed: [],
      snapshot: { ...snapshot, originalItems: new Set(), unloaded: true },
    }));
}

/** The O2M and M2M collections of `instance` that hold an array, except the `known` ones. */
function loadedCollections(
  instance: any,
  entityClass: ClazzType<any>,
  known: ReadonlySet<string> = new Set(),
): CollectionSnapshot[] {
  const snapshots: CollectionSnapshot[] = [];

  // OneToMany
  const o2mMeta: OneToManyMetadata<any>[] =
    Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];
  for (const rel of o2mMeta) {
    if (known.has(rel.propertyKey)) continue;
    const arr = readLoadedRelationValue(instance, rel.propertyKey);
    if (!Array.isArray(arr)) continue;

    const ChildEntity = rel.getRelatedEntity();
    const fkColumn = resolveFkColumn(rel, ChildEntity);

    snapshots.push({
      propertyKey: rel.propertyKey,
      relationType: "oneToMany",
      originalItems: new Set(arr),
      relatedEntity: ChildEntity,
      fkColumn,
      mappedBy: rel.mappedBy,
      cascade: rel.cascade,
    });
  }

  // ManyToMany
  const m2mMeta: ManyToManyMetadata<any>[] =
    Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];
  for (const rel of m2mMeta) {
    if (known.has(rel.propertyKey)) continue;
    const arr = readLoadedRelationValue(instance, rel.propertyKey);
    if (!Array.isArray(arr)) continue;
    const joinTable = joinTableOf(rel);
    if (!joinTable) continue;

    snapshots.push({
      propertyKey: rel.propertyKey,
      relationType: "manyToMany",
      originalItems: new Set(arr),
      relatedEntity: rel.getRelatedEntity(),
      joinTable,
    });
  }

  return snapshots;
}

/** The baseline of an inverse-side relation that holds `value`. */
export function counterpartSnapshot(rel: CounterpartRelation, value: any): CollectionSnapshot {
  return {
    propertyKey: rel.property,
    relationType: "oneToOne",
    originalItems: new Set(value && !Array.isArray(value) ? [value] : []),
    relatedEntity: rel.relatedEntity,
    mappedBy: rel.relation,
  };
}

/**
 * Diff current collection array vs snapshot. Returns null if unchanged.
 */
export function diffCollection(
  instance: any,
  snapshot: CollectionSnapshot,
): CollectionDiff | null {
  if (snapshot.relationType === "oneToOne") {
    // Only a row given to the relation is written: the row it held before
    // keeps its key, as a child taken out of a collection does.
    const current = readLoadedRelationValue(instance, snapshot.propertyKey);
    if (!current || Array.isArray(current) || snapshot.originalItems.has(current)) return null;
    return { added: [current], removed: [...snapshot.originalItems], snapshot };
  }
  const desc = Object.getOwnPropertyDescriptor(instance, snapshot.propertyKey);
  // An own accessor is an unloaded lazy proxy: it must not be fired, and its
  // "no loaded value" must NOT read as "collection removed" (that would
  // orphan-delete every original item).
  if (desc && !("value" in desc)) return null;
  const currentArr = desc ? desc.value : instance[snapshot.propertyKey];
  if (!Array.isArray(currentArr)) {
    // Collection removed entirely — treat all original items as removed
    if (snapshot.originalItems.size === 0) return null;
    return {
      added: [],
      removed: [...snapshot.originalItems],
      snapshot,
    };
  }

  const currentSet = new Set(currentArr);
  const added: any[] = [];
  const removed: any[] = [];

  for (const item of currentArr) {
    if (!snapshot.originalItems.has(item)) added.push(item);
  }

  for (const item of snapshot.originalItems) {
    if (!currentSet.has(item)) removed.push(item);
  }

  if (added.length === 0 && removed.length === 0) return null;

  return { added, removed, snapshot };
}

/**
 * Resolve the child entity's foreign-key DB column name for a @OneToMany
 * relation, mirroring RelationMetadataResolver.resolveManyToOneMetadata so that
 * query paths (lazy load, cascade-delete criteria) target the real column.
 *
 * Resolution order for the inverse @ManyToOne (matched by `mappedBy`):
 *   1. @RelationColumn({ name }) → its name (or `${prop}Id` when omitted)
 *   2. deprecated @ManyToOne({ joinColumn }) option
 *   3. a backing @Column named `${prop}Id` → its DB name
 *   4. fallback: the relation property name (legacy column-name == property key)
 *
 * NOTE: this returns the DB column, suitable for WHERE/criteria. To WRITE the FK
 * on a cascade-inserted child (which goes through em.save, not a raw column),
 * use {@link resolveFkWriteKeys} — save reads the shadow accessor, not the raw
 * column.
 *
 * Exported for reuse by CascadeProcessor and LazyRelationInjector.
 */
export function resolveFkColumn(
  rel: OneToManyMetadata<any>,
  ChildEntity: ClazzType<any>,
): string {
  const mappedBy = rel.mappedBy;

  // 1. @RelationColumn wins (may declare an FK with no backing @Column).
  const relationColumns: RelationColumnMetadata[] =
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, ChildEntity) ?? [];
  const relCol = relationColumns.find((rc) => rc.propertyKey === mappedBy);
  if (relCol) return relCol.name ?? `${mappedBy}Id`;

  // 2. Deprecated joinColumn option.
  const manyToOneMeta: any[] =
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, ChildEntity) ?? [];
  const match = manyToOneMeta.find((m: any) => m.columnName === mappedBy);
  if (match?.joinColumn) return match.joinColumn;

  // 3. Backing @Column following the `${prop}Id` convention.
  // COLUMN_TOKEN lives on the PROTOTYPE (property decorator), unlike the
  // relation tokens which live on the constructor — reading it off the
  // constructor silently skipped this step and fell through to the legacy
  // property-name fallback, producing broken `WHERE "relationProp" = ?` SQL.
  const columnsMeta: any[] =
    Reflect.getMetadata(COLUMN_TOKEN, ChildEntity.prototype) ?? [];
  const fkProp = `${mappedBy}Id`;
  const colMatch = columnsMeta.find((c: any) => c.propertyKey === fkProp);
  if (colMatch) return colMatch.name ?? fkProp;

  // 4. Legacy fallback.
  return mappedBy;
}

/**
 * FK write targets for setting a cascade-inserted child's foreign key.
 *
 * em.save resolves a @ManyToOne FK from (in order) the relation object, the
 * shadow accessor `${prop}Id`, or an explicit `option.fkProperty` — never from
 * the raw join-column DB name. So a cascade insert must write the shadow (and
 * fkProperty), not just the raw column, or the FK is silently dropped when the
 * FK is declared via @RelationColumn with no backing @Column.
 * Shared with CascadeHandler.cascadeSaveOneToMany via
 * {@link fkWriteKeysFromManyToOne} / {@link foreignKeyValues}.
 */
export interface FkWriteKeys {
  /** Legacy raw target: joinColumn option, else the relation property name. */
  fkColumn: string;
  /** Shadow accessor `${manyToOneProp}Id` — the key em.save actually reads. */
  shadowKey: string;
  /** Explicit @ManyToOne({ fkProperty }) backing property, when configured. */
  fkPropertyKey?: string;
}

/**
 * Derive the FK write targets from an already-matched inverse @ManyToOne
 * metadata entry (undefined when the child declares none — the legacy
 * column-name == property-key fallback). Single source for the key
 * derivation, whichever metadata store the match came from.
 */
export function fkWriteKeysFromManyToOne(
  match:
    | { columnName?: string; joinColumn?: string; option?: { fkProperty?: string } }
    | undefined,
  mappedBy: string,
): FkWriteKeys {
  return {
    fkColumn: match?.joinColumn ?? mappedBy,
    shadowKey: `${match?.columnName ?? mappedBy}Id`,
    fkPropertyKey: match?.option?.fkProperty,
  };
}

/**
 * Resolve the FK write targets for the inverse @ManyToOne of a @OneToMany
 * relation (matched by `mappedBy`).
 */
export function resolveFkWriteKeys(
  mappedBy: string,
  ChildEntity: ClazzType<any>,
): FkWriteKeys {
  // A @Column on the relation property itself: the key goes nowhere else.
  if (columnsOf(ChildEntity).some((col) => col.propertyKey === mappedBy)) {
    return { fkColumn: mappedBy, shadowKey: mappedBy };
  }
  const manyToOneMeta: any[] =
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, ChildEntity) ?? [];
  const match = manyToOneMeta.find((m: any) => m.columnName === mappedBy);
  return fkWriteKeysFromManyToOne(match, mappedBy);
}

/**
 * What a cascade writes on a child: its parent's key under every FK target,
 * so the FK survives em.save regardless of how it is declared. `keyFor` gives
 * the key in the form the child carries under a property: one may be a
 * `@Column` with a transformer while the others are not.
 */
export function foreignKeyValues(
  keys: FkWriteKeys,
  keyFor: (property: string) => unknown,
): Record<string, unknown> {
  const values: Record<string, unknown> = {
    [keys.fkColumn]: keyFor(keys.fkColumn),
    [keys.shadowKey]: keyFor(keys.shadowKey),
  };
  if (keys.fkPropertyKey) values[keys.fkPropertyKey] = keyFor(keys.fkPropertyKey);
  return values;
}
