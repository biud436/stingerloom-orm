/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { MyClassConstructor } from "./MyClassConstructor";
import type { QueryResult } from "../types/QueryResult";
import { BaseResultTransformer } from "./BaseResultTransformer";
import { deserializeEntity } from "./deserializer/DeserializeEntity";
import { DeserializerRegistry } from "./deserializer/DeserializerRegistry";
import { ClassTransformerDeserializer } from "./deserializer/ClassTransformerDeserializer";
import {
  ENTITY_TOKEN,
  COLUMN_TOKEN,
  MANY_TO_ONE_TOKEN,
  ManyToOneMetadata,
  ONE_TO_ONE_TOKEN,
  OneToOneMetadata,
} from "../decorators";
import {
  RELATION_COLUMN_TOKEN,
  RelationColumnMetadata,
} from "../decorators/RelationColumn";
import { ClazzType } from "../utils";
import { ColumnMetadata } from "../scanner/ColumnScanner";
import { resolveOneToOneJoinColumns } from "./RelationMetadataResolver";
import { columnMetadataRead } from "./ColumnReadTransform";
import { setNotFound } from "./LazyLoader";
import { declaredKeyProperty, isOtherProperty, relationKeyProperty } from "./relationKeys";

export type ForeignObject<T = any> = { [key: string]: T };

/**
 * The alias a `find()` read gives each column of a JOINed relation:
 * `<relation>__<column>`. A single underscore collided with the reading
 * entity's own columns — the related primary key of `owner` was aliased
 * `owner_id`, the very name of the owner's join column, so the row held one
 * value for both and a JOIN that found no row (a soft-deleted or filtered
 * parent) read the key back as NULL; and any `owner_<x>` column was folded
 * into the related object.
 */
export function joinedColumnAlias(relation: string, column: string): string {
  return `${relation}${JOINED_COLUMN_SEPARATOR}${column}`;
}

const JOINED_COLUMN_SEPARATOR = "__";

/**
 * How a row is built when it may belong to any class of an inheritance
 * hierarchy: the class its discriminator names, and the row cut to that
 * class's columns.
 */
export type RowClassifier = (row: Record<string, any>) => {
  entityClass: MyClassConstructor<any>;
  row: Record<string, any>;
};

/**
 * The relations a read JOINed into its rows, by property name. A relation
 * whose target is the root of a hierarchy carries the {@link RowClassifier}
 * its rows are built through; the others are built as the declared class.
 */
export type JoinedRelations = ReadonlyMap<string, RowClassifier | undefined>;

/**
 * One row of a polymorphic JOINED read, cut to the subclass whose table is
 * `prefix`: that subclass's columns (`<prefix>_<column>`) under their bare
 * names, the root's columns as they are, and neither the other subclasses'
 * columns nor the discriminator. `allPrefixes` are every subclass's table.
 * `isOwn` names the keys that are not a subclass's, whatever they begin with.
 */
export function joinedSubclassRow(
  row: Record<string, any>,
  discriminatorColumnName: string,
  prefix: string | undefined,
  allPrefixes: Iterable<string>,
  isOwn: (key: string) => boolean = () => false,
): Record<string, any> {
  const flatRow: Record<string, any> = {};
  for (const key in row) {
    if (key === discriminatorColumnName) continue;
    if (isOwn(key)) {
      flatRow[key] = row[key];
      continue;
    }
    if (prefix && key.startsWith(`${prefix}_`)) {
      flatRow[key.substring(prefix.length + 1)] = row[key];
      continue;
    }
    let isOtherChild = false;
    for (const other of allPrefixes) {
      if (other !== prefix && key.startsWith(`${other}_`)) {
        isOtherChild = true;
        break;
      }
    }
    if (!isOtherChild) flatRow[key] = row[key];
  }
  return flatRow;
}

// ── Strategy 1: Per-entity metadata cache ─────────────────
// Instead of calling Reflect.getMetadata() + rebuilding Maps on every row,
// we compute once per entity class and cache the result.

interface CachedColumnInfo {
  columns: ColumnMetadata[];
  /**
   * column DB name → entity propertyKey (entries where name !== propertyKey,
   * plus each undeclared column of a key over several columns, mapped to itself)
   */
  remapMap: Map<string, string> | null;
  /** Whether a row key is a column of a JOINed relation, by row key (see `isJoinedColumn`). */
  joinedColumns: Map<string, boolean>;
  /** True if any column has a transformer or transform function */
  hasTransformers: boolean;
  /** Columns that have transformer.from or legacy transform */
  transformColumns: Array<{ key: string; from: (raw: any) => any }>;
}

let columnInfoCache = new WeakMap<Function, CachedColumnInfo>();

// ── Strategy 2: Per-entity relation metadata cache ────────
// transformNested() runs fillPropertiesToForeignObject() once per row, and
// each call re-read MANY_TO_ONE_TOKEN / ONE_TO_ONE_TOKEN via Reflect — plus
// one more lookup per relation for the nested fan-out. Relation metadata is
// attached at class-definition / registration time (decorators and
// EntitySchemaRegistrar both run before the first query on a class), so a
// per-class cache is safe. Classes with no relation metadata yet are not
// cached, so a class queried before its relations are registered (unusual,
// but possible with incremental EntitySchema registration) is re-read.
//
// A OneToOne's join column is resolved as the DDL resolves it — the decorator
// stores only the deprecated `joinColumn` option, so an owning side declared
// with `@RelationColumn` or a `${property}Id` @Column would read as the
// inverse side and never be hydrated from the JOIN the read emitted.

interface CachedRelationInfo {
  manyToOne: ManyToOneMetadata<any>[] | undefined;
  oneToOne: OneToOneMetadata<any>[] | undefined;
}

let relationInfoCache = new WeakMap<Function, CachedRelationInfo>();

function getCachedRelationInfo(entityClass: Function): CachedRelationInfo {
  let cached = relationInfoCache.get(entityClass);
  if (cached) return cached;

  const oneToOne = Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) as
    | OneToOneMetadata<any>[]
    | undefined;
  cached = {
    manyToOne: Reflect.getMetadata(MANY_TO_ONE_TOKEN, entityClass) as
      | ManyToOneMetadata<any>[]
      | undefined,
    oneToOne:
      oneToOne && resolveOneToOneJoinColumns(entityClass as ClazzType<any>, oneToOne),
  };
  if (cached.manyToOne || cached.oneToOne) {
    relationInfoCache.set(entityClass, cached);
  }
  return cached;
}

function getCachedColumnInfo(entityClass: MyClassConstructor<any>): CachedColumnInfo {
  let cached = columnInfoCache.get(entityClass);
  if (cached) return cached;

  const columns: ColumnMetadata[] | undefined = Reflect.getMetadata(
    COLUMN_TOKEN,
    entityClass.prototype ?? entityClass,
  );

  if (!columns || columns.length === 0) {
    cached = {
      columns: [],
      remapMap: null,
      joinedColumns: new Map(),
      hasTransformers: false,
      transformColumns: [],
    };
    columnInfoCache.set(entityClass, cached);
    return cached;
  }

  // Build remap map
  let remapMap: Map<string, string> | null = null;
  for (const col of columns) {
    if (col.name && col.propertyKey && col.name !== col.propertyKey) {
      if (!remapMap) remapMap = new Map();
      remapMap.set(col.name, col.propertyKey);
    }
  }

  // Also remap RelationColumn-managed FK columns (e.g. `user_id` →
  // `userId`). The default shadow is `${relationProperty}Id`; entities
  // that don't follow that convention can override via `@ManyToOne(...,
  // { fkProperty })` / `@OneToOne(..., { fkProperty })`. Without this,
  // responses built from saved entities under SnakeNamingStrategy leak
  // the raw `user_id` key out to the API.
  const relationColumns: RelationColumnMetadata[] | undefined =
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entityClass) ??
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entityClass.prototype);
  const m2oRelations: ManyToOneMetadata<any>[] | undefined =
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, entityClass) ??
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, entityClass.prototype);
  const o2oRelations: OneToOneMetadata<any>[] | undefined =
    Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ??
    Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass.prototype);
  if (relationColumns) {
    const fkPropertyByRelationProp = new Map<string, string>();
    if (m2oRelations) {
      for (const r of m2oRelations) {
        const fk = r.option?.fkProperty;
        if (fk) fkPropertyByRelationProp.set(r.columnName, fk);
      }
    }
    if (o2oRelations) {
      for (const r of o2oRelations) {
        const fk = r.option?.fkProperty;
        if (fk) fkPropertyByRelationProp.set(r.propertyKey, fk);
      }
    }

    // A key over several columns keeps each column under its own name,
    // unless a @Column declares it. The entry also marks the column as one of
    // the entity's own in a JOINed row, where its name may read like the
    // alias of a relation's column (see `isJoinedColumn`).
    const declared = new Set(columns.map((col) => col.name));
    for (const rel of relationColumns) {
      for (const part of rel.columns ?? []) {
        if (declared.has(part.name)) continue;
        if (!remapMap) remapMap = new Map();
        if (!remapMap.has(part.name)) remapMap.set(part.name, part.name);
      }
    }

    for (const rel of relationColumns) {
      if (!rel.name || !rel.propertyKey) continue;
      if (declaredKeyProperty(rel.propertyKey, rel.name, columns) !== undefined) continue;
      const shadow =
        fkPropertyByRelationProp.get(rel.propertyKey) ??
        relationKeyProperty(rel.propertyKey, rel.name, columns);
      if (rel.name === shadow) continue;
      if (!remapMap) remapMap = new Map();
      // Don't clobber an explicit @Column remap entry.
      if (!remapMap.has(rel.name)) {
        remapMap.set(rel.name, shadow);
      }
    }
  }

  // A join column given by the `joinColumn` option keeps its own name, unless
  // that is another column's property: the key would overwrite its value.
  const optionRelations = [
    ...(m2oRelations ?? []).map((rel) => ({ relation: rel.columnName, rel })),
    ...(o2oRelations ?? []).map((rel) => ({ relation: rel.propertyKey, rel })),
  ];
  for (const { relation, rel } of optionRelations) {
    const { joinColumn } = rel;
    if (!joinColumn || remapMap?.has(joinColumn) || !isOtherProperty(columns, joinColumn)) continue;
    if (!remapMap) remapMap = new Map();
    remapMap.set(joinColumn, rel.option?.fkProperty ?? relationKeyProperty(relation, joinColumn, columns));
  }

  // Build transform list
  const transformColumns: Array<{ key: string; from: (raw: any) => any }> = [];
  const entityName = (entityClass as { name?: string }).name ?? "Entity";
  for (const col of columns) {
    const key = col.propertyKey ?? col.name;
    if (!key) continue;
    const from = columnMetadataRead(col, entityName);
    if (from) transformColumns.push({ key, from });
  }

  cached = {
    columns,
    remapMap,
    joinedColumns: new Map(),
    hasTransformers: transformColumns.length > 0,
    transformColumns,
  };
  columnInfoCache.set(entityClass, cached);
  return cached;
}

/**
 * Remap DB row keys (column names) to entity property keys.
 * Uses cached remap map to avoid per-row Reflect.getMetadata() calls.
 */
function remapRowToPropertyKeys(
  entityClass: MyClassConstructor<any>,
  row: any,
): any {
  if (!row) return row;
  const { remapMap } = getCachedColumnInfo(entityClass);
  if (!remapMap) return row;

  const remapped: any = {};
  for (const key in row) {
    remapped[remapMap.get(key) ?? key] = row[key];
  }
  return remapped;
}

/**
 * Whether `key` of a row of `entityClass` is a column of a relation the read
 * JOINed (see {@link joinedColumnAlias}) and not one of the entity's own.
 */
function isJoinedColumn(entityClass: MyClassConstructor<any>, key: string): boolean {
  const { columns, joinedColumns } = getCachedColumnInfo(entityClass);
  let joined = joinedColumns.get(key);
  if (joined === undefined) {
    const { manyToOne, oneToOne } = getCachedRelationInfo(entityClass);
    const relations = [
      ...(manyToOne ?? []).map((rel) => rel.columnName),
      ...(oneToOne ?? []).map((rel) => rel.propertyKey),
    ];
    joined =
      relations.some((relation) => key.startsWith(joinedColumnAlias(relation, ""))) &&
      !columns.some((col) => col.name === key);
    joinedColumns.set(key, joined);
  }
  return joined;
}

/** `row` without the keys in `omit`. */
function withoutKeys(row: any, omit: readonly string[]): any {
  if (!row || typeof row !== "object") return row;
  const copy = { ...row };
  for (const key of omit) delete copy[key];
  return copy;
}

export class ResultTransformer implements BaseResultTransformer {
  /**
   * Returns true when the query result is empty.
   */
  private hasNoResults(queryResult: QueryResult<any> | undefined): boolean {
    return !queryResult?.results || queryResult.results.length === 0;
  }

  /**
   * Apply column-level transformers using cached transform list.
   */
  private applyColumnTransforms<T>(entityClass: MyClassConstructor<T>, instance: T): T {
    if (!instance) return instance;
    const { hasTransformers, transformColumns } = getCachedColumnInfo(entityClass);
    if (!hasTransformers) return instance;

    for (const { key, from } of transformColumns) {
      const raw = (instance as any)[key];
      if (raw !== undefined && raw !== null) {
        (instance as any)[key] = from(raw);
      }
    }

    return instance;
  }

  /**
   * Extracts all non-foreign-key properties from an entity.
   */
  private extractBaseEntity<T>(
    entityClass: MyClassConstructor<T>,
    row: any,
    baseEntity: any,
  ) {
    const { remapMap } = getCachedColumnInfo(entityClass);

    for (const key in row) {
      // A row key with a remap entry is a column of this entity (e.g.
      // `created_at` → `createdAt`, or a @RelationColumn FK like
      // `project_id` → `projectId`). So is every other key, `full_name`
      // included, except the columns of the JOINed relations.
      const remapped = remapMap?.get(key);
      if (remapped !== undefined) {
        baseEntity[remapped] = row[key];
      } else if (!isJoinedColumn(entityClass, key)) {
        baseEntity[key] = row[key];
      }
    }
  }

  /**
   * Creates an empty entity.
   */
  private buildNullEntity() {
    return undefined;
  }

  /**
   * Creates an empty entity collection.
   */
  private buildEmptyEntities<T>(): T[] {
    return [] as T[];
  }

  /**
   * Creates a foreign-key object.
   */
  private createForeignObject<T = any>(): ForeignObject<T> {
    return {};
  }

  /**
   * The key prefix of a JOINed relation's columns (see {@link joinedColumnAlias}).
   */
  private addSeparatorToColumnName(columnName: string): string {
    return `${columnName}${JOINED_COLUMN_SEPARATOR}`;
  }

  /**
   * Converts a SQL result into a single entity.
   */
  public toEntity<T>(
    entityClass: MyClassConstructor<T>,
    result: QueryResult<any> | undefined,
  ): T | undefined {
    if (this.hasNoResults(result)) {
      return this.buildNullEntity();
    }

    const r = result!;

    const remapped = remapRowToPropertyKeys(entityClass, r.results[0]);
    return this.applyColumnTransforms(entityClass, deserializeEntity(entityClass, remapped));
  }

  /**
   * Converts a SQL result into an array of entities.
   *
   * Batches the deserializer invocation: `class-transformer` (and other
   * `Deserializer` impls) natively accept an array and amortize per-row
   * function-call / option-merging / internal-scan overhead. For large
   * result sets this is materially cheaper than one call per row.
   */
  public toEntities<T>(
    entityClass: MyClassConstructor<T>,
    result: QueryResult<any> | undefined,
    omit?: readonly string[],
  ): T[] {
    if (this.hasNoResults(result)) {
      return this.buildEmptyEntities<T>();
    }

    const r = result!;
    const info = getCachedColumnInfo(entityClass);

    // The default deserializer reads each row in one pass: rename, clone,
    // transform. A deserializer set through the registry gets the rows as
    // below, renamed first.
    const deserializer = DeserializerRegistry.getInstance().getDeserializer();
    if (
      deserializer instanceof ClassTransformerDeserializer &&
      deserializer.deserialize === ClassTransformerDeserializer.prototype.deserialize
    ) {
      const read = deserializer.readRows(entityClass, r.results, info, omit);
      if (read) return read;
    }
    if (omit && omit.length > 0) {
      return this.toEntities(entityClass, { ...r, results: r.results.map((row) => withoutKeys(row, omit)) });
    }

    // Fast path — no remap + no transformers → batch-deserialize the raw rows.
    if (!info.remapMap && !info.hasTransformers) {
      return deserializeEntity(entityClass, r.results) as unknown as T[];
    }

    // Standard path with remap: build a single array of remapped rows, then
    // deserialize in one call. The `for`-loop + preallocated result array
    // avoids the closure allocation of `.map(...)` on hot paths.
    const remappedRows = new Array(r.results.length);
    for (let i = 0; i < r.results.length; i++) {
      remappedRows[i] = remapRowToPropertyKeys(entityClass, r.results[i]);
    }
    const entities = deserializeEntity(entityClass, remappedRows) as unknown as T[];

    if (!info.hasTransformers) return entities;

    for (let i = 0; i < entities.length; i++) {
      this.applyColumnTransforms(entityClass, entities[i]);
    }
    return entities;
  }

  /**
   * One row as an instance of `entityClass`. With `joined` — the relations
   * the query JOINed — their columns (`<relation>__<column>`) become the
   * relation objects, as {@link transformNested} builds them.
   */
  private toRowEntity<T>(
    entityClass: MyClassConstructor<T>,
    row: any,
    joined?: JoinedRelations,
  ): T {
    if (!joined || joined.size === 0) {
      return this.applyColumnTransforms(
        entityClass,
        deserializeEntity(entityClass, remapRowToPropertyKeys(entityClass, row)),
      );
    }
    const baseEntity: { [key: string]: any } = {};
    this.extractBaseEntity(entityClass, row, baseEntity);
    return this.applyColumnTransforms(
      entityClass,
      this.fillPropertiesToForeignObject(entityClass, baseEntity, row, new Set(), joined),
    );
  }

  /**
   * Deserializes a result set where rows may be different subclass types (STI).
   * Reads the discriminator column from each row and instantiates
   * the correct child entity class. `joined`: the relations the rows carry
   * eagerly JOINed (see {@link toRowEntity}).
   */
  public toPolymorphicEntities<T>(
    rootEntityClass: MyClassConstructor<T>,
    result: QueryResult<any> | undefined,
    discriminatorMap: Map<string, MyClassConstructor<any>>,
    discriminatorColumnName: string,
    joined?: JoinedRelations,
    rowShape?: (entityClass: MyClassConstructor<any>, row: any) => any,
  ): T[] {
    if (this.hasNoResults(result)) {
      return this.buildEmptyEntities<T>();
    }

    const r = result!;
    return r.results.map((item) => {
      const discValue = item[discriminatorColumnName];
      const TargetClass =
        (discValue != null ? discriminatorMap.get(String(discValue)) : undefined) ??
        rootEntityClass;
      // The class is read off the full row; `rowShape` then cuts the row to
      // that class's columns (a SINGLE_TABLE row carries every subtype's).
      const row = rowShape ? rowShape(TargetClass, item) : item;
      return this.toRowEntity(TargetClass, row, joined) as T;
    });
  }

  /**
   * Deserializes a TPT (JOINED) polymorphic result set.
   * Root columns are unprefixed; child columns are prefixed as `childTable_colName`.
   * Uses the discriminator column to determine the correct subclass,
   * then strips the prefix for matching child columns. `joined`: the
   * relations the rows carry eagerly JOINed (see {@link toRowEntity}).
   * `rootKeys`: the row keys that are the root's own columns, for one that
   * begins like a child's prefix.
   */
  public toTPTPolymorphicEntities<T>(
    rootEntityClass: MyClassConstructor<T>,
    result: QueryResult<any> | undefined,
    discriminatorMap: Map<string, MyClassConstructor<any>>,
    discriminatorColumnName: string,
    childTablePrefixMap: Map<string, string>,
    joined?: JoinedRelations,
    rootKeys?: ReadonlySet<string>,
  ): T[] {
    if (this.hasNoResults(result)) {
      return this.buildEmptyEntities<T>();
    }

    const allPrefixes = new Set(childTablePrefixMap.values());
    const isOwn = (key: string) => rootKeys?.has(key) === true || isJoinedColumn(rootEntityClass, key);

    const r = result!;
    return r.results.map((item) => {
      const discValue = item[discriminatorColumnName];
      const TargetClass =
        (discValue != null
          ? discriminatorMap.get(String(discValue))
          : undefined) ?? rootEntityClass;

      const childPrefix = discValue != null
        ? childTablePrefixMap.get(String(discValue))
        : undefined;

      const flatRow = joinedSubclassRow(item, discriminatorColumnName, childPrefix, allPrefixes, isOwn);
      return this.toRowEntity(TargetClass, flatRow, joined) as T;
    });
  }

  /**
   * Transform SQL result to entity or entity array.
   */
  public transform<T>(
    entityClass: MyClassConstructor<T>,
    result: QueryResult<any> | undefined,
  ): T | T[] | undefined {
    if (this.hasNoResults(result)) {
      return this.buildNullEntity();
    }

    const r = result!;

    const isSingleEntity = r.results.length === 1;
    if (isSingleEntity) {
      return this.applyColumnTransforms(entityClass, deserializeEntity(entityClass, r.results[0]));
    }

    return r.results.map((item) => this.applyColumnTransforms(entityClass, deserializeEntity(entityClass, item)));
  }

  /**
   * Populates a foreign-key object with its contents.
   *
   * `visited` tracks entity classes already in the current recursion chain
   * so self-referencing relations (e.g. `Issue.parent → Issue`) and cycles
   * (`A → B → A`) terminate. The relation is still attached, but its nested
   * ManyToOne/OneToOne fan-out stops at the cycle boundary — the SELECT
   * only joins one level deep anyway, so deeper expansion would yield empty
   * objects regardless.
   *
   * `joined` names the relations the query JOINed (see
   * {@link JoinedRelations}). The others are left off the entity, as a read
   * without them leaves them: a `null` would say the row has no related row,
   * and saving the entity back would clear its foreign key.
   */
  private fillPropertiesToForeignObject<T>(
    entityClass: MyClassConstructor<T>,
    baseEntity: ForeignObject<any>,
    resultSet: any,
    visited: Set<Function> = new Set(),
    joined?: JoinedRelations,
  ) {
    visited.add(entityClass as unknown as Function);

    // Fetch the foreign-key metadata (cached per class — this runs per row).
    const manyToOneMappingMetadata = getCachedRelationInfo(entityClass)
      .manyToOne as ManyToOneMetadata<T>[] | undefined;

    if (manyToOneMappingMetadata) {
      for (const { columnName } of manyToOneMappingMetadata) {
        if (!baseEntity[columnName]) {
          baseEntity[columnName] = this.createForeignObject();
        }
      }

      // Build a separate object for the foreign-key data of each ManyToOne relation.
      for (const { getMappingEntity, columnName } of manyToOneMappingMetadata) {
        if (joined && !joined.has(columnName)) {
          delete baseEntity[columnName];
          continue;
        }
        const ForeignClass = getMappingEntity() as ClazzType<T>;

        const prefix = this.addSeparatorToColumnName(columnName);
        const foreignObject = this.createForeignObject();

        // Filter the foreign-key columns out of the JOIN result to build the object.
        let selected = false;
        for (const key in resultSet) {
          if (key.startsWith(prefix)) {
            foreignObject[key.substring(prefix.length)] = resultSet[key];
            selected = true;
          }
        }
        // No column under the prefix: the query did not JOIN this relation
        // (only a nested level gets here without `joined`).
        if (!selected) {
          delete baseEntity[columnName];
          continue;
        }

        baseEntity[columnName] = this.buildJoinedRelation(
          ForeignClass,
          foreignObject,
          visited,
          joined?.get(columnName),
        );
      }
    }

    // Handle OneToOne relations (same aliases as ManyToOne: see joinedColumnAlias).
    const oneToOneMappingMetadata = getCachedRelationInfo(entityClass).oneToOne;

    if (oneToOneMappingMetadata) {
      for (const rel of oneToOneMappingMetadata) {
        if (!rel.joinColumn) continue; // Owning side only

        const propertyKey = rel.propertyKey;
        if (joined && !joined.has(propertyKey)) {
          delete baseEntity[propertyKey];
          continue;
        }
        const RelatedClass = rel.getRelatedEntity() as ClazzType<any>;

        const prefix = this.addSeparatorToColumnName(propertyKey);
        const foreignObject = this.createForeignObject();

        let selected = false;
        for (const key in resultSet) {
          if (key.startsWith(prefix)) {
            foreignObject[key.substring(prefix.length)] = resultSet[key];
            selected = true;
          }
        }
        if (!selected) {
          delete baseEntity[propertyKey];
          continue;
        }

        baseEntity[propertyKey] = this.buildJoinedRelation(
          RelatedClass,
          foreignObject,
          visited,
          joined?.get(propertyKey),
        );
      }
    }

    // baseEntity is always a per-row local object here (transformNested and
    // the recursive calls both build it fresh), and deserializeEntity only
    // reads it — no defensive copy needed.
    return this.markNotFound(entityClass, deserializeEntity(entityClass, baseEntity));
  }

  /** Marks the to-one relations of `instance` whose JOIN matched no row (see `setNotFound`). */
  private markNotFound<T>(entityClass: MyClassConstructor<T>, instance: T): T {
    const { manyToOne = [], oneToOne = [] } = getCachedRelationInfo(entityClass);
    const row = instance as Record<string, unknown>;
    for (const { columnName } of manyToOne) {
      if (row[columnName] === null) setNotFound(row, columnName);
    }
    for (const { propertyKey, joinColumn } of oneToOne) {
      if (joinColumn && row[propertyKey] === null) setNotFound(row, propertyKey);
    }
    return instance;
  }

  /**
   * The entity one JOINed relation's columns build — `foreignObject` holds
   * them under their DB names, the relation prefix stripped — or null when
   * the LEFT JOIN matched no row.
   *
   * `classify`, given when the relation targets the root of a hierarchy,
   * builds the row as the subclass its discriminator names, cut to that
   * class's columns, as a read of the root does.
   */
  private buildJoinedRelation(
    DeclaredClass: MyClassConstructor<any>,
    foreignObject: ForeignObject<any>,
    visited: Set<Function>,
    classify: RowClassifier | undefined,
  ): any {
    if (this.isDeepNull(foreignObject)) return null;
    const { entityClass, row } = classify
      ? classify(foreignObject)
      : { entityClass: DeclaredClass, row: foreignObject };

    // Nested relations match their prefix inside this relation's
    // prefix-stripped columns (`author__team__id` → `team__id`). Matching it
    // against the whole row picked up any JOIN of the reading entity that
    // shares the name — a Post's own `team` became its author's `team`.
    if (
      getCachedRelationInfo(entityClass).manyToOne &&
      !visited.has(entityClass as unknown as Function)
    ) {
      this.fillPropertiesToForeignObject(entityClass, row, row, visited);
    }

    // Reverse-map the DB column names to the related entity's property keys
    // (so a NamingStrategy / @Column({name}) on the FK side hydrates
    // correctly), then apply that entity's read transforms
    // (boolean/json/custom).
    return this.applyColumnTransforms(
      entityClass,
      this.markNotFound(
        entityClass,
        deserializeEntity(entityClass, remapRowToPropertyKeys(entityClass, row)),
      ),
    );
  }

  /**
   * Recursively checks if an object is "deep null": all leaf values are null/undefined.
   */
  private isDeepNull(obj: ForeignObject<any>): boolean {
    for (const key in obj) {
      const v = obj[key];
      if (v === null || v === undefined) continue;
      if (typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
        if (this.isDeepNull(v)) continue;
      }
      return false;
    }
    return true;
  }

  /**
   * Converts a SQL result into either a single entity or an array of entities.
   */
  public transformNested<T>(
    entityClass: MyClassConstructor<T>,
    queryResult: QueryResult<any> | undefined,
    relations?: { [key: string]: MyClassConstructor<any> },
    joined?: JoinedRelations,
  ): T | T[] | undefined {
    if (this.hasNoResults(queryResult)) {
      return this.buildNullEntity();
    }

    const r = queryResult!;

    const transformedResults = r.results.map<any>((row) => {
      const baseEntity: { [key: string]: any } = {};

      this.extractBaseEntity(entityClass, row, baseEntity);

      const finalEntity = this.fillPropertiesToForeignObject(
        entityClass,
        baseEntity,
        row,
        new Set(),
        joined,
      );

      // The eager-join path must apply the root entity's read transforms too —
      // the non-eager toEntity/toEntities paths already do this.
      return this.applyColumnTransforms(entityClass, finalEntity);
    });

    const isSingleResult = transformedResults.length === 1;

    return isSingleResult ? transformedResults[0] : transformedResults;
  }
}

/**
 * Clear the per-entity column info cache.
 * Exposed for testing; not part of the public API.
 * @internal
 */
export function clearColumnInfoCache(): void {
  // WeakMap doesn't have clear(), so replace the module-level variables.
  // Since WeakMap entries are GC'd when the key is GC'd, this is mainly for tests.
  columnInfoCache = new WeakMap();
  relationInfoCache = new WeakMap();
}
