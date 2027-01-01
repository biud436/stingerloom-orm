/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType, Logger } from "../utils";
import {
  ColumnMetadata,
  EntityScannerMetadata,
  EntityScanner,
  ManyToOneScanner,
  OneToManyScanner,
  ManyToManyScanner,
  OneToOneScanner,
} from "../scanner";
import { getScannerInstance } from "../scanner/ScannerContainer";
import { MetadataLayerRegistry } from "../scanner/MetadataScanner";
import { cachedClassMetadata } from "./cachedClassMetadata";
import { statedRelation } from "./LazyLoader";
import {
  ENTITY_TOKEN,
  MANY_TO_ONE_TOKEN,
  ManyToOneMetadata,
  ONE_TO_MANY_TOKEN,
  OneToManyMetadata,
  MANY_TO_MANY_TOKEN,
  ManyToManyMetadata,
  DELETED_AT_TOKEN,
  CREATE_TIMESTAMP_TOKEN,
  UPDATE_TIMESTAMP_TOKEN,
  ONE_TO_ONE_TOKEN,
  OneToOneMetadata,
  COLUMN_TOKEN,
  VERSION_TOKEN,
  RELATION_COLUMN_TOKEN,
  RelationColumnMetadata,
} from "../decorators";
import {
  relationJoinColumns,
  type JoinColumnRef,
  type RelationColumnPart,
} from "../decorators/RelationColumn";
import { MetadataContext } from "../metadata/MetadataContext";
import {
  sameKeyValue,
  sharedColumnConflict,
  sharedPrimaryKeyConflict,
} from "./entity-manager/CompositeKey";
import { columnsOf, relationKeyProperty, storedKeyValue } from "./relationKeys";
import { buildWhereValueTransform, withDayKeys, type WhereValueTransform } from "./WhereValueTransform";

/** The relation kinds {@link RelationMetadataResolver} caches lookups for. */
type RelationKind = "ManyToOne" | "OneToMany" | "ManyToMany" | "OneToOne";

/**
 * A relation whose foreign key is a column of the declaring entity's table —
 * a `@ManyToOne`, or the owning side of a `@OneToOne` — in the one shape the
 * write paths read a key through.
 */
export interface ForeignKeyRelation {
  /** The relation property (`author` for `author: Author`). */
  propertyKey: string;
  /** The FK column on the declaring entity's table. */
  joinColumn: string;
  /** The related entity, whose referenced key a related instance contributes. */
  getRelatedEntity: () => ClazzType<unknown>;
  /** The related column the join column holds, when it is not the primary key. */
  references?: string;
  /**
   * Every FK column with the related column it holds. One entry for a
   * single-column key (`joinColumn` / `references`); a key over several
   * columns lists each, and `joinColumn` is its first.
   */
  joinColumns: readonly JoinColumnRef[];
  /** The property a row states a single-column key under (see `relationKeyProperty`). */
  keyProperty: string;
  /** An explicit FK property (`option.fkProperty`), besides `keyProperty`. */
  fkProperty?: string;
  /**
   * For a key over several columns: its join columns that the entity's
   * primary key or another relation's key also holds, such as a `tenant_id`
   * in both the primary key and the key of a parent. Clearing the relation
   * leaves these columns alone, and a related instance must give them the
   * value the other mappings give.
   */
  sharedColumns?: ReadonlyMap<string, SharedJoinColumn>;
  /**
   * What the entity's columns with a write transformer, and its columns and
   * keys of type `date`, store for a value of the property that is named.
   */
  toStored?: WhereValueTransform;
}

/** A join column another mapping of the entity also holds (see {@link ForeignKeyRelation.sharedColumns}). */
export interface SharedJoinColumn {
  /** The primary key column, when the join column is part of the entity's primary key. */
  primaryKey?: ColumnMetadata;
  /** The other relations whose key holds the column, each with the column's position in it. */
  relations: ReadonlyArray<{ rel: ForeignKeyRelation; part: number }>;
}

/**
 * Sets {@link ForeignKeyRelation.sharedColumns} on each relation of
 * `relations` whose key spans several columns. `columns` are the columns of
 * the entity that holds every relation.
 */
function markSharedColumns(
  relations: ForeignKeyRelation[],
  columns: readonly ColumnMetadata[],
): void {
  const primary = new Map(
    columns.filter((col) => col.options?.primary).map((col) => [col.name, col]),
  );
  for (const rel of relations) {
    if (!isCompositeJoin(rel)) continue;
    const shared = new Map<string, SharedJoinColumn>();
    for (const ref of rel.joinColumns) {
      const others = relations.flatMap((other) =>
        other === rel
          ? []
          : other.joinColumns.flatMap((col, part) =>
              col.name === ref.name ? [{ rel: other, part }] : [],
            ),
      );
      const primaryKey = primary.get(ref.name);
      if (primaryKey || others.length > 0) {
        shared.set(ref.name, { primaryKey, relations: others });
      }
    }
    if (shared.size > 0) rel.sharedColumns = shared;
  }
}

/** A FK column paired with the related column whose value it holds. */
export interface JoinColumnPair {
  /** The FK column on the owning table. */
  joinColumn: string;
  /** The related entity's column. */
  referenced: ColumnMetadata;
}

/**
 * Each FK column of a relation paired with the column of the related entity
 * (`columns`) it holds — the named one, or the primary key for a
 * single-column key that names none. Undefined when a named column is not
 * among `columns`; the relation graph check reports that at register().
 */
export function joinColumnPairsIn(
  joinColumns: readonly JoinColumnRef[],
  columns: readonly ColumnMetadata[],
): JoinColumnPair[] | undefined {
  const pairs: JoinColumnPair[] = [];
  for (const ref of joinColumns) {
    const referenced =
      joinColumns.length === 1
        ? referencedColumnIn(columns, ref.referencedColumn)
        : columns.find((col) => col.name === ref.referencedColumn) ??
          columns.find((col) => col.propertyKey === ref.referencedColumn);
    if (!referenced) return undefined;
    pairs.push({ joinColumn: ref.name, referenced });
  }
  return pairs;
}

/**
 * `pairs` in the order of the related entity's primary key (`columns`), for
 * the constraint of a key over several columns. MySQL and MariaDB accept a
 * foreign key only when its referenced columns lead an index of the target
 * in the same order, so a list that names the key columns in another order
 * failed there. Each join column stays with the column it holds, so the key
 * is the same on every dialect.
 */
export function pairsInKeyOrder(
  pairs: readonly JoinColumnPair[],
  columns: readonly ColumnMetadata[],
): JoinColumnPair[] {
  const keyOrder = columns.filter((col) => col.options?.primary).map((col) => col.name);
  const position = (pair: JoinColumnPair) => {
    const at = keyOrder.indexOf(pair.referenced.name);
    return at < 0 ? keyOrder.length : at;
  };
  return [...pairs].sort((a, b) => position(a) - position(b));
}

/** Whether a relation's foreign key spans two or more columns. */
export function isCompositeJoin(rel: { joinColumns?: readonly JoinColumnRef[] }): boolean {
  return (rel.joinColumns?.length ?? 0) > 1;
}

/** `rel` resolved to the columns of a `@RelationColumn` over several columns. */
function withCompositeColumns<R extends { joinColumn?: string; references?: string; joinColumns?: JoinColumnRef[] }>(
  rel: R,
  parts: readonly RelationColumnPart[],
): R {
  return {
    ...rel,
    joinColumn: parts[0].name,
    references: undefined,
    joinColumns: parts.map((part) => ({ name: part.name, referencedColumn: part.referencedColumn })),
  };
}

/**
 * The column among `columns` a join column holds the value of: the one
 * `references` names (by DB column or property), otherwise the primary key.
 */
export function referencedColumnIn(
  columns: readonly ColumnMetadata[],
  references: string | undefined,
): ColumnMetadata | undefined {
  if (references) {
    const named =
      columns.find((col) => col.name === references) ??
      columns.find((col) => col.propertyKey === references);
    if (named) return named;
  }
  return columns.find((col) => col.options?.primary);
}

/**
 * Pure metadata lookup layer. No DB calls, no side effects.
 * Resolves entity/relation metadata via the layered store, with a Reflect fallback.
 */
export class RelationMetadataResolver {
  private readonly logger = new Logger(RelationMetadataResolver.name);

  /**
   * Dedup keys (`${entity}.${property}`) for @ManyToOne relations whose
   * foreign-key column could not be resolved. Keeps the
   * "FK will not be persisted" warning to one emission per relation instead
   * of one per query; the relation cache alone would repeat it whenever
   * metadata changes.
   */
  private readonly warnedUnresolvedManyToOneFk = new Set<string>();

  /**
   * The relation lookups' results, per merged metadata view. A save asks for
   * the same entity's relations a dozen times (validation, cascades, join
   * columns), and each lookup walks the class chain and reads decorator
   * metadata. The view is the map `resolveAll()` returns for the current
   * context, so each tenant gets its own entries; an entry also records the
   * registry's {@link MetadataLayerRegistry.generation} and is dropped once
   * metadata changes.
   */
  private readonly relationCache = new WeakMap<
    Map<string, unknown>,
    { generation: number; byKind: Map<RelationKind, Map<Function, readonly unknown[]>> }
  >();

  /**
   * `compute()` for `entity`, cached per metadata view — see
   * {@link relationCache}. The result is a frozen copy: callers share it.
   */
  private cachedRelations<R>(kind: RelationKind, entity: Function, compute: () => R[]): R[] {
    const registry = MetadataLayerRegistry.getInstance();
    const view = registry.resolveAll<unknown>();
    const generation = registry.generation();
    let cache = this.relationCache.get(view);
    if (!cache || cache.generation !== generation) {
      cache = { generation, byKind: new Map() };
      this.relationCache.set(view, cache);
    }
    let byEntity = cache.byKind.get(kind);
    if (!byEntity) {
      byEntity = new Map();
      cache.byKind.set(kind, byEntity);
    }
    let result = byEntity.get(entity);
    if (!result) {
      result = Object.freeze([...compute()]);
      byEntity.set(entity, result);
    }
    return result as R[];
  }

  /**
   * Looks up entity metadata through the layered metadata system.
   *
   * Lookup priority:
   * 1. EntityScanner.scan() — through MetadataLayerRegistry (multi-tenant layer support)
   * 2. Reflect.getMetadata() — static metadata attached directly to the class by decorators (fallback)
   */
  resolveEntityMetadata<T>(
    entity: ClazzType<T>,
  ): EntityScannerMetadata | null {
    const context = MetadataContext.isActive()
      ? MetadataContext.getCurrentTenant()
      : "public";

    // 1. Lookup through the layered metadata system (multi-tenant support)
    const entityScanner = getScannerInstance(EntityScanner);
    const layeredMetadata = entityScanner.scan(entity);
    if (layeredMetadata) {
      return layeredMetadata;
    }

    // 2. Reflect fallback (metadata attached directly by decorators — single-tenant compatibility)
    const reflectMetadata = Reflect.getMetadata(ENTITY_TOKEN, entity) as
      | EntityScannerMetadata
      | undefined;

    if (reflectMetadata) {
      this.logger.warn(
        `[resolveEntityMetadata] "${entity.name}" resolved via Reflect.getMetadata fallback (context: "${context}"). ` +
          `This entity was not found in the layered store.`,
      );
    } else {
      this.logger.error(
        `[resolveEntityMetadata] "${entity.name}" not found in any metadata source (context: "${context}")`,
      );
    }

    return reflectMetadata ?? null;
  }

  /**
   * Returns the name of the column marked with the @DeletedAt decorator, or null if none.
   */
  getDeletedAtColumn<T>(entity: ClazzType<T>): string | null {
    return cachedClassMetadata<string>(DELETED_AT_TOKEN, entity) ?? null;
  }

  /**
   * Returns the name of the column marked with the @CreateTimestamp decorator.
   */
  getCreateTimestampColumn<T>(entity: ClazzType<T>): string | null {
    return cachedClassMetadata<string>(CREATE_TIMESTAMP_TOKEN, entity) ?? null;
  }

  /**
   * Returns the name of the column marked with the @UpdateTimestamp decorator.
   */
  getUpdateTimestampColumn<T>(entity: ClazzType<T>): string | null {
    return cachedClassMetadata<string>(UPDATE_TIMESTAMP_TOKEN, entity) ?? null;
  }

  /**
   * Returns the name of the column marked with the @Version decorator, or null if none.
   */
  getVersionColumn<T>(entity: ClazzType<T>): string | null {
    return cachedClassMetadata<string>(VERSION_TOKEN, entity) ?? null;
  }

  /**
   * The relations of one kind that `entity` declares or inherits, from the
   * scanner: its superclasses' first, each property once, holding the
   * declaration closest to `entity`. The scanner files a relation under the
   * class that declares it, so looking up `entity` alone dropped every
   * inherited relation as soon as the subclass declared one of its own.
   */
  private withInherited<R extends { target: Function }>(
    scanner: { getByTarget<M extends { target: Function }>(target: Function): M[] },
    entity: ClazzType<any>,
    propertyOf: (relation: R) => string,
  ): R[] {
    const chain: Function[] = [];
    for (
      let cls: Function | null = entity;
      cls && cls !== Function.prototype && cls !== Object;
      cls = Object.getPrototypeOf(cls)
    ) {
      chain.unshift(cls);
    }
    const byProperty = new Map<string, R>();
    for (const cls of chain) {
      for (const relation of scanner.getByTarget<R>(cls)) {
        byProperty.set(propertyOf(relation), relation);
      }
    }
    return [...byProperty.values()];
  }

  /**
   * Looks up ManyToOne relation metadata through the layered metadata system.
   *
   * Lookup priority:
   * 1. ManyToOneScanner — through MetadataLayerRegistry (multi-tenant layer support)
   * 2. Reflect.getMetadata() — static metadata attached directly by decorators (fallback)
   */
  resolveManyToOneMetadata<T>(
    entity: ClazzType<T>,
  ): ManyToOneMetadata<any>[] {
    return this.cachedRelations("ManyToOne", entity, () => this.computeManyToOneMetadata(entity));
  }

  private computeManyToOneMetadata<T>(
    entity: ClazzType<T>,
  ): ManyToOneMetadata<any>[] {
    // 1. Lookup through the layered metadata system (multi-tenant support)
    const allRelations = this.withInherited<ManyToOneMetadata<any>>(
      getScannerInstance(ManyToOneScanner),
      entity,
      (rel) => rel.columnName,
    );

    if (allRelations.length > 0) {
      return this.resolveJoinColumnsFromColumnMeta(entity, allRelations);
    }

    // 2. Reflect fallback (metadata attached directly by decorators — single-tenant compatibility)
    const reflectMetadata =
      (Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity) as
        | ManyToOneMetadata<any>[]
        | undefined) ??
      (Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity.prototype) as
        | ManyToOneMetadata<any>[]
        | undefined);

    if (reflectMetadata && reflectMetadata.length > 0) {
      this.logger.warn(
        `[resolveManyToOneMetadata] "${entity.name}" ManyToOne resolved via Reflect.getMetadata fallback.`,
      );
      return this.resolveJoinColumnsFromColumnMeta(entity, reflectMetadata);
    }

    return [];
  }

  /**
   * Automatically resolves the joinColumn for a ManyToOne relation.
   *
   * Resolution priority:
   * 1. @RelationColumn metadata (explicit name or automatic inference)
   * 2. If the @ManyToOne option explicitly specifies joinColumn → use it as-is
   * 3. If the same entity declares a `{propertyName}Id` property via @Column
   *    → use that @Column's actual DB column name (name) as the FK column
   * 4. If none of the above apply → joinColumn remains unset
   */
  resolveJoinColumnsFromColumnMeta(
    entity: ClazzType<any>,
    relations: ManyToOneMetadata<any>[],
  ): ManyToOneMetadata<any>[] {
    // Look up @RelationColumn metadata
    const relationColumns: RelationColumnMetadata[] =
      Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity) ??
      Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity.prototype) ??
      [];

    // Look up @Column metadata (property key → column metadata)
    const columnsMeta: ColumnMetadata[] =
      Reflect.getMetadata(COLUMN_TOKEN, entity) ??
      Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ??
      [];

    return relations.map((rel) =>
      this.withReferencedColumnName(this.resolveManyToOneJoinColumn(entity, rel, relationColumns, columnsMeta)),
    );
  }

  /**
   * `rel` with its `references` named by the target's DB column. A relation
   * may name the referenced column by property (`isoCode`) or by column
   * (`iso_code`); the constraint, joins and filters write it into SQL, so
   * it is resolved to the column here, once. A name that matches no column
   * is kept as written — the relation graph check reports it at register().
   */
  private withReferencedColumnName(rel: ManyToOneMetadata<any>): ManyToOneMetadata<any> {
    if (!rel.references && !isCompositeJoin(rel)) return rel;
    let target: ClazzType<any> | undefined;
    try {
      target = rel.getMappingEntity() as ClazzType<any>;
    } catch {
      return rel;
    }
    if (typeof target !== "function") return rel;
    const columns = this.resolveEntityMetadata(target)?.columns ?? [];
    if (isCompositeJoin(rel)) {
      return { ...rel, joinColumns: referencedByColumnName(rel.joinColumns!, columns) };
    }
    if (columns.some((col: ColumnMetadata) => col.name === rel.references)) return rel;
    const byProperty = columns.find((col: ColumnMetadata) => col.propertyKey === rel.references);
    return byProperty?.name ? { ...rel, references: byProperty.name } : rel;
  }

  private resolveManyToOneJoinColumn(
    entity: ClazzType<any>,
    rel: ManyToOneMetadata<any>,
    relationColumns: RelationColumnMetadata[],
    columnsMeta: ColumnMetadata[],
  ): ManyToOneMetadata<any> {
    // 1. Check @RelationColumn metadata first (highest priority)
    const relCol = relationColumns.find(
      (rc) => rc.propertyKey === rel.columnName,
    );
    if (relCol?.columns) return withCompositeColumns(rel, relCol.columns);
    if (relCol) {
      let resolvedName = relCol.name;
      if (!resolvedName) {
        resolvedName = `${rel.columnName}Id`;
        this.logger.warn(
          `@RelationColumn name not specified for '${rel.columnName}' on ${entity.name}, inferred '${resolvedName}'.`,
        );
      }
      return {
        ...rel,
        joinColumn: resolvedName,
        references: relCol.referencedColumn ?? rel.references,
      };
    }

    // 2. If option.joinColumn is already specified → keep it as-is
    if (rel.joinColumn) return rel;

    // 3. Search for an @Column matching the `{propertyName}Id` pattern
    const fkPropertyName = `${rel.columnName}Id`;
    const matchingColumn = columnsMeta.find(
      (col: ColumnMetadata) => col.propertyKey === fkPropertyName,
    );

    if (matchingColumn) {
      // Use the @Column's actual DB name (name if provided, otherwise propertyKey)
      return {
        ...rel,
        joinColumn: matchingColumn.name ?? fkPropertyName,
      };
    }

    // 4. None of the above resolved an FK column. A @ManyToOne is always the
    //    owning side, so an unresolved joinColumn means the FK is silently
    //    dropped on insert/update and the relation cannot be loaded — warn so
    //    the misconfiguration is visible instead of corrupting data quietly.
    this.warnUnresolvedManyToOneFk(entity, rel.columnName, fkPropertyName);
    return rel;
  }

  /**
   * Emit a one-time warning that a @ManyToOne relation has no resolvable
   * foreign-key column. Deduplicated per `entity.property` so a misconfigured
   * relation on a hot entity does not flood the log on every query.
   */
  private warnUnresolvedManyToOneFk(
    entity: ClazzType<any>,
    property: string,
    fkPropertyName: string,
  ): void {
    const key = `${entity.name}.${property}`;
    if (this.warnedUnresolvedManyToOneFk.has(key)) return;
    this.warnedUnresolvedManyToOneFk.add(key);
    this.logger.warn(
      `@ManyToOne '${property}' on ${entity.name} has no resolvable foreign-key ` +
        `column: no @RelationColumn, no 'joinColumn' option, and no '${fkPropertyName}' ` +
        `@Column was found. The FK will NOT be persisted on insert/update and the ` +
        `relation cannot be loaded. Add @RelationColumn({ name: "..." }) to the ` +
        `'${property}' property (or declare a '${fkPropertyName}' @Column).`,
    );
  }

  /**
   * Looks up OneToMany relation metadata through the layered metadata system.
   *
   * Lookup priority:
   * 1. OneToManyScanner — through MetadataLayerRegistry (multi-tenant layer support)
   * 2. Reflect.getMetadata() — static metadata attached directly by decorators (fallback)
   */
  resolveOneToManyMetadata<T>(
    entity: ClazzType<T>,
  ): OneToManyMetadata<any>[] {
    return this.cachedRelations("OneToMany", entity, () => this.computeOneToManyMetadata(entity));
  }

  private computeOneToManyMetadata<T>(
    entity: ClazzType<T>,
  ): OneToManyMetadata<any>[] {
    // 1. Lookup through the layered metadata system (multi-tenant support)
    const allRelations = this.withInherited<OneToManyMetadata<any>>(
      getScannerInstance(OneToManyScanner),
      entity,
      (rel) => rel.propertyKey,
    );

    if (allRelations.length > 0) {
      return allRelations;
    }

    // 2. Reflect fallback (metadata attached directly by decorators — single-tenant compatibility)
    const reflectMetadata =
      (Reflect.getMetadata(ONE_TO_MANY_TOKEN, entity) as
        | OneToManyMetadata<any>[]
        | undefined) ??
      (Reflect.getMetadata(ONE_TO_MANY_TOKEN, entity.prototype) as
        | OneToManyMetadata<any>[]
        | undefined);

    if (reflectMetadata && reflectMetadata.length > 0) {
      this.logger.warn(
        `[resolveOneToManyMetadata] "${entity.name}" OneToMany resolved via Reflect.getMetadata fallback.`,
      );
      return reflectMetadata;
    }

    return [];
  }

  /**
   * Looks up ManyToMany relation metadata through the layered metadata system.
   *
   * Lookup priority:
   * 1. ManyToManyScanner — through MetadataLayerRegistry (multi-tenant layer support)
   * 2. Reflect.getMetadata() — static metadata attached directly by decorators (fallback)
   */
  resolveManyToManyMetadata<T>(
    entity: ClazzType<T>,
  ): ManyToManyMetadata<any>[] {
    return this.cachedRelations("ManyToMany", entity, () => this.computeManyToManyMetadata(entity));
  }

  private computeManyToManyMetadata<T>(
    entity: ClazzType<T>,
  ): ManyToManyMetadata<any>[] {
    // 1. Lookup through the layered metadata system (multi-tenant support)
    const allRelations = this.withInherited<ManyToManyMetadata<any>>(
      getScannerInstance(ManyToManyScanner),
      entity,
      (rel) => rel.propertyKey,
    );

    if (allRelations.length > 0) {
      return allRelations;
    }

    // 2. Reflect fallback (metadata attached directly by decorators — single-tenant compatibility)
    const reflectMetadata =
      (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) as
        | ManyToManyMetadata<any>[]
        | undefined) ??
      (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity.prototype) as
        | ManyToManyMetadata<any>[]
        | undefined);

    if (reflectMetadata && reflectMetadata.length > 0) {
      this.logger.warn(
        `[resolveManyToManyMetadata] "${entity.name}" ManyToMany resolved via Reflect.getMetadata fallback.`,
      );
      return reflectMetadata;
    }

    return [];
  }

  /**
   * Looks up OneToOne relation metadata through the layered metadata system.
   *
   * Lookup priority:
   * 1. OneToOneScanner — through MetadataLayerRegistry (multi-tenant layer support)
   * 2. Reflect.getMetadata() — static metadata attached directly by decorators (fallback)
   */
  resolveOneToOneMetadata<T>(
    entity: ClazzType<T>,
  ): OneToOneMetadata<any>[] {
    return this.cachedRelations("OneToOne", entity, () => this.computeOneToOneMetadata(entity));
  }

  private computeOneToOneMetadata<T>(
    entity: ClazzType<T>,
  ): OneToOneMetadata<any>[] {
    // 1. Lookup through the layered metadata system (multi-tenant support)
    const allRelations = this.withInherited<OneToOneMetadata<any>>(
      getScannerInstance(OneToOneScanner),
      entity,
      (rel) => rel.propertyKey,
    );

    if (allRelations.length > 0) {
      return this.resolveJoinColumnsFromColumnMetaForOneToOne(
        entity,
        allRelations,
      );
    }

    // 2. Reflect fallback (metadata attached directly by decorators — single-tenant compatibility)
    const reflectMetadata =
      (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entity) as
        | OneToOneMetadata<any>[]
        | undefined) ??
      (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entity.prototype) as
        | OneToOneMetadata<any>[]
        | undefined);

    if (reflectMetadata && reflectMetadata.length > 0) {
      this.logger.warn(
        `[resolveOneToOneMetadata] "${entity.name}" OneToOne resolved via Reflect.getMetadata fallback.`,
      );
      return this.resolveJoinColumnsFromColumnMetaForOneToOne(
        entity,
        reflectMetadata,
      );
    }

    return [];
  }

  /**
   * Automatically resolves the joinColumn for a OneToOne relation.
   * Resolution priority matches ManyToOne:
   * 1. @RelationColumn > 2. option.joinColumn > 3. `{propName}Id` @Column
   */
  resolveJoinColumnsFromColumnMetaForOneToOne(
    entity: ClazzType<any>,
    relations: OneToOneMetadata<any>[],
  ): OneToOneMetadata<any>[] {
    return resolveOneToOneJoinColumns(entity, relations, (propertyKey, name) =>
      this.logger.warn(
        `@RelationColumn name not specified for '${propertyKey}' on ${entity.name}, inferred '${name}'.`,
      ),
    ).map((rel) => {
      if (!isCompositeJoin(rel)) return rel;
      let target: ClazzType<any> | undefined;
      try {
        target = rel.getRelatedEntity() as ClazzType<any>;
      } catch {
        return rel;
      }
      if (typeof target !== "function") return rel;
      const columns = this.resolveEntityMetadata(target)?.columns ?? [];
      return { ...rel, joinColumns: referencedByColumnName(rel.joinColumns!, columns) };
    });
  }

  /**
   * Each FK column of `rel` paired with the column of `RelatedEntity` it
   * holds. Reads, writes and cascades match rows through these columns, the
   * same ones the foreign key constraint names. Undefined when a column the
   * relation names is not a column of `RelatedEntity`.
   */
  resolveJoinColumnPairs(
    rel: { joinColumn?: string; references?: string; joinColumns?: readonly JoinColumnRef[] },
    RelatedEntity: ClazzType<any>,
  ): JoinColumnPair[] | undefined {
    return joinColumnPairsIn(
      relationJoinColumns(rel),
      this.resolveEntityMetadata(RelatedEntity)?.columns ?? [],
    );
  }

  /**
   * Refuses `value`, as the database holds it, for column `part` of `rel`'s
   * key when the column is shared (see {@link ForeignKeyRelation.sharedColumns})
   * and `row` gives it another value: through its primary key property, or
   * through the related entity of another relation. Writing it would move the
   * row to another primary key, or leave the other relation pointing at a row
   * `row` did not name. A declared `@Column` that is neither is a copy of the key, which
   * the relation overrides, so it is not compared.
   *
   * `save()` and the write buffer check the key a related instance gives;
   * the cascades check the key of the parent they write into a child.
   */
  assertSharedKeyAgrees(
    rel: ForeignKeyRelation,
    part: number,
    value: unknown,
    row: Record<string, unknown>,
  ): void {
    const column = rel.joinColumns[part]?.name;
    const shared = column === undefined ? undefined : rel.sharedColumns?.get(column);
    if (!shared || value === undefined || value === null) return;
    if (shared.primaryKey) {
      const property = shared.primaryKey.propertyKey ?? shared.primaryKey.name;
      const own = row[property];
      if (own !== undefined && own !== null && !sameKeyValue(storedKeyValue(shared.primaryKey, own), value)) {
        throw sharedPrimaryKeyConflict(rel.propertyKey, column!, property);
      }
    }
    for (const other of shared.relations) {
      const stated = this.statedKeyPart(other.rel, row, other.part);
      if (stated !== undefined && stated !== null && !sameKeyValue(stated, value)) {
        throw sharedColumnConflict(rel.propertyKey, other.rel.propertyKey, column!);
      }
    }
  }

  /**
   * The value the related instance (or bare key) `row` states for `rel`
   * gives column `part` of its key, as the database holds it. Undefined when
   * `row` states no related entity, or one without that key property.
   */
  statedKeyPart(
    rel: ForeignKeyRelation,
    row: Record<string, unknown>,
    part: number,
  ): unknown {
    const related = statedRelation(row, rel.propertyKey);
    if (related === undefined || related === null) return undefined;
    const composite = isCompositeJoin(rel);
    if (typeof related !== "object") return composite ? undefined : related;
    const Related = rel.getRelatedEntity() as ClazzType<any>;
    const referenced = composite
      ? this.resolveJoinColumnPairs(rel, Related)?.[part]?.referenced
      : this.resolveReferencedColumn(rel.references, Related);
    if (!referenced) return undefined;
    return storedKeyValue(
      referenced,
      (related as Record<string, unknown>)[referenced.propertyKey ?? referenced.name],
    );
  }

  /**
   * The property a row of `entity` carries a column of a key over several
   * columns under: the one a `@Column` declares for it, else the column name
   * (see {@link collectFkPropertyMappings}). Reads find the key there, and
   * the writes and cascades put it there.
   */
  joinColumnProperty(entity: ClazzType<any>, joinColumn: string): string {
    const declared = this.resolveEntityMetadata(entity)?.columns.find(
      (col) => col.name === joinColumn,
    );
    return declared ? (declared.propertyKey ?? declared.name) : joinColumn;
  }

  /** `relationKeyProperty` for a relation of `entity`. */
  relationKeyProperty(
    entity: ClazzType<any>,
    relation: string,
    rel: { joinColumn?: string; option?: { fkProperty?: string } } | undefined,
  ): string {
    return relationKeyProperty(relation, rel?.joinColumn, columnsOf(entity), rel?.option?.fkProperty);
  }

  /**
   * The column of `RelatedEntity` a join column holds the value of: the one
   * the relation's `references` names (by DB column or property), otherwise
   * the primary key. Reads, writes and cascades all match rows through this
   * column, the same one the foreign key constraint points at.
   */
  resolveReferencedColumn(
    references: string | undefined,
    RelatedEntity: ClazzType<any>,
  ): ColumnMetadata | undefined {
    return referencedColumnIn(
      this.resolveEntityMetadata(RelatedEntity)?.columns ?? [],
      references,
    );
  }

  /**
   * The column of `entity` that the rows of a `@OneToMany` hold in their
   * join column: what the owning `@ManyToOne` (`mappedBy`) references.
   */
  resolveOneToManyParentKey<T>(
    entity: ClazzType<T>,
    rel: OneToManyMetadata<any>,
  ): ColumnMetadata | undefined {
    const owner = this.resolveManyToOneMetadata(rel.getRelatedEntity()).find(
      (m) => m.columnName === rel.mappedBy,
    );
    return this.resolveReferencedColumn(owner?.references, entity);
  }

  /**
   * The relations whose foreign key `entity`'s rows hold: every `@ManyToOne`
   * and the owning side of every `@OneToOne` — the ones with a resolved join
   * column, the same test the DDL uses to give a relation its column.
   */
  resolveForeignKeyRelations<T>(entity: ClazzType<T>): ForeignKeyRelation[] {
    const relations: ForeignKeyRelation[] = [];
    const columns = this.resolveEntityMetadata(entity)?.columns;
    const toStored = withDayKeys(buildWhereValueTransform(columns), () => this.dayKeys(entity));
    for (const rel of this.resolveManyToOneMetadata(entity)) {
      if (!rel.joinColumn) continue;
      relations.push({
        propertyKey: rel.columnName,
        joinColumn: rel.joinColumn,
        getRelatedEntity: () => rel.getMappingEntity() as ClazzType<unknown>,
        keyProperty: this.relationKeyProperty(entity, rel.columnName, rel),
        fkProperty: rel.option?.fkProperty,
        references: rel.references,
        joinColumns: relationJoinColumns(rel),
        toStored,
      });
    }
    for (const rel of this.resolveOneToOneMetadata(entity)) {
      if (!rel.joinColumn) continue;
      relations.push({
        propertyKey: rel.propertyKey,
        joinColumn: rel.joinColumn,
        getRelatedEntity: rel.getRelatedEntity as () => ClazzType<unknown>,
        keyProperty: this.relationKeyProperty(entity, rel.propertyKey, rel),
        fkProperty: rel.option?.fkProperty,
        joinColumns: relationJoinColumns(rel),
        toStored,
      });
    }
    if (relations.some(isCompositeJoin)) {
      markSharedColumns(relations, columns ?? []);
    }
    return relations;
  }

  /**
   * FK backing-property mappings for `qAlias` / property→column resolution.
   *
   * Given an entity with `@ManyToOne workspace + @RelationColumn({ name: "workspace_id" })`,
   * Stingerloom's convention is to expose the FK value through a sibling
   * `workspaceId` property. The DDL/INSERT path knows about that column
   * because it goes through `resolveManyToOneMetadata()`, but
   * `buildPropertyToColumnMap()` only iterated `@Column` metadata — so
   * `qAlias(Entity).workspaceId.eq(...)` rendered as `entity.workspaceId`
   * (camelCase) and the database rejected the unknown column.
   *
   * This helper closes the gap by listing FK property → join column pairs.
   * Two sources are merged, with explicit overrides winning over the convention:
   *
   * 1. The convention `{relationProp}Id` (e.g. `workspaceId` for relation `workspace`).
   * 2. An explicit `option.fkProperty` from `@ManyToOne` / `@OneToOne` for users
   *    who don't follow the convention (e.g. `wsId`, `authorRef`). #301
   *
   * A key over several columns maps each column no `@Column` declares to
   * itself instead.
   */
  collectFkPropertyMappings<T>(entity: ClazzType<T>): Map<string, string> {
    const map = new Map<string, string>();

    // A key over several columns has no one FK property. Each of its columns
    // is reached through its own @Column when the entity declares one, and
    // otherwise under its column name, as reads and writes carry it.
    const compositeColumns = (joinColumns: readonly JoinColumnRef[]) => {
      const declared = new Set(
        (this.resolveEntityMetadata(entity)?.columns ?? []).map((col) => col.name),
      );
      for (const ref of joinColumns) {
        if (!declared.has(ref.name)) map.set(ref.name, ref.name);
      }
    };

    for (const rel of this.resolveManyToOneMetadata(entity)) {
      if (!rel.joinColumn) continue;
      if (isCompositeJoin(rel)) {
        compositeColumns(relationJoinColumns(rel));
        continue;
      }
      map.set(this.relationKeyProperty(entity, rel.columnName, rel), rel.joinColumn);
      const fkProperty = rel.option?.fkProperty;
      if (fkProperty) map.set(fkProperty, rel.joinColumn);
    }

    for (const rel of this.resolveOneToOneMetadata(entity)) {
      if (!rel.joinColumn) continue;
      if (isCompositeJoin(rel)) {
        compositeColumns(relationJoinColumns(rel));
        continue;
      }
      map.set(this.relationKeyProperty(entity, rel.propertyKey, rel), rel.joinColumn);
      const fkProperty = rel.option?.fkProperty;
      if (fkProperty) map.set(fkProperty, rel.joinColumn);
    }

    return map;
  }

  /**
   * The names `entity` has for a join column that holds a `date` and that no
   * `@Column` declares: the column name, and the key properties of the
   * relation. Nothing else says that such a value is a day.
   */
  dayKeys(entity: ClazzType<any>): ReadonlySet<string> {
    const names = new Set<string>();
    const columns = columnsOf(entity);
    const collect = (
      rel: { joinColumn?: string; references?: string; joinColumns?: readonly JoinColumnRef[]; option?: { fkProperty?: string } },
      property: string,
      Related: ClazzType<any> | undefined,
    ) => {
      if (!rel.joinColumn || !Related) return;
      const single = isCompositeJoin(rel) ? undefined : this.resolveReferencedColumn(rel.references, Related);
      const pairs = single
        ? [{ joinColumn: rel.joinColumn, referenced: single }]
        : (this.resolveJoinColumnPairs(rel, Related) ?? []);
      for (const { joinColumn, referenced } of pairs) {
        if (referenced.options?.type !== "date" || columns.some((col) => col.name === joinColumn)) continue;
        names.add(joinColumn);
        if (!single) continue;
        names.add(this.relationKeyProperty(entity, property, rel));
        if (rel.option?.fkProperty) names.add(rel.option.fkProperty);
      }
    };
    for (const rel of this.resolveManyToOneMetadata(entity)) {
      collect(rel, rel.columnName, rel.getMappingEntity?.() as ClazzType<any>);
    }
    for (const rel of this.resolveOneToOneMetadata(entity)) {
      collect(rel, rel.propertyKey, rel.getRelatedEntity?.() as ClazzType<any>);
    }
    return names;
  }

  /**
   * Each `@ManyToOne` and owning `@OneToOne` of `entity`, by relation
   * property name, mapped to the join column it writes on the entity's table
   * (`device` → `device_id`).
   *
   * Kept apart from {@link collectFkPropertyMappings}: a relation name in a
   * `where` or `select` means the related row, not its key, so only the
   * places that name key columns — index declarations and conflict targets —
   * take it as the join column.
   */
  collectRelationJoinColumns<T>(entity: ClazzType<T>): Map<string, string> {
    const map = new Map<string, string>();
    // A key over several columns is not one column; its columns are named
    // individually.
    for (const rel of this.resolveManyToOneMetadata(entity)) {
      if (rel.joinColumn && !isCompositeJoin(rel)) map.set(rel.columnName, rel.joinColumn);
    }
    for (const rel of this.resolveOneToOneMetadata(entity)) {
      if (rel.joinColumn && !isCompositeJoin(rel)) map.set(rel.propertyKey, rel.joinColumn);
    }
    return map;
  }

  /**
   * Finalizes the joinTable information for a ManyToMany relation.
   * For the owning side (joinTable present), returns it as-is; for the inverse side (mappedBy),
   * fetches joinTable from the owning side.
   */
  resolveManyToManyJoinTable<T>(rel: ManyToManyMetadata<any>): {
    joinTableName: string;
    joinColumn: string;
    inverseJoinColumn: string;
  } | null {
    if (rel.joinTable) {
      return {
        joinTableName: rel.joinTable.name,
        joinColumn: rel.joinTable.joinColumn,
        inverseJoinColumn: rel.joinTable.inverseJoinColumn,
      };
    }

    // Inverse side: fetch joinTable from the owning side referenced by mappedBy
    if (rel.mappedBy) {
      const RelatedEntity = rel.getRelatedEntity();
      const relatedManyToMany = this.resolveManyToManyMetadata(RelatedEntity);
      const ownerRel = relatedManyToMany.find(
        (r) => r.propertyKey === rel.mappedBy && r.joinTable,
      );
      if (ownerRel?.joinTable) {
        // Inverse side — swap joinColumn and inverseJoinColumn
        return {
          joinTableName: ownerRel.joinTable.name,
          joinColumn: ownerRel.joinTable.inverseJoinColumn,
          inverseJoinColumn: ownerRel.joinTable.joinColumn,
        };
      }
    }

    return null;
  }
}

/**
 * The join column of each `@OneToOne` the way the DDL and the writers see it:
 * a `@RelationColumn` first (an unnamed one infers `${property}Id`, reported
 * through `onInferred`), then the `joinColumn` option, then a
 * `${property}Id` `@Column`'s DB name. A relation none of them names is the
 * inverse side and keeps no join column.
 *
 * Reads decorator metadata only, so code without a resolver at hand — the
 * result hydrator — finds the owning side by the same rules.
 */
export function resolveOneToOneJoinColumns(
  entity: ClazzType<any>,
  relations: OneToOneMetadata<any>[],
  onInferred?: (propertyKey: string, name: string) => void,
): OneToOneMetadata<any>[] {
  const relationColumns: RelationColumnMetadata[] =
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity) ??
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity.prototype) ??
    [];

  const columnsMeta: ColumnMetadata[] =
    Reflect.getMetadata(COLUMN_TOKEN, entity) ??
    Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ??
    [];

  return relations.map((rel) => {
    const relCol = relationColumns.find(
      (rc) => rc.propertyKey === rel.propertyKey,
    );
    if (relCol?.columns) return withCompositeColumns(rel, relCol.columns);
    if (relCol) {
      let resolvedName = relCol.name;
      if (!resolvedName) {
        resolvedName = `${rel.propertyKey}Id`;
        onInferred?.(rel.propertyKey, resolvedName);
      }
      return { ...rel, joinColumn: resolvedName };
    }

    if (rel.joinColumn) return rel;

    const fkPropertyName = `${rel.propertyKey}Id`;
    const matchingColumn = columnsMeta.find(
      (col: ColumnMetadata) => col.propertyKey === fkPropertyName,
    );
    if (!matchingColumn) return rel;

    return { ...rel, joinColumn: matchingColumn.name ?? fkPropertyName };
  });
}

/**
 * `joinColumns` with each referenced column named by its DB column. A key
 * may name the target's columns by property (`orderNo`) or by column
 * (`order_no`); the constraint, joins and filters write them into SQL, so
 * they are resolved here, once. A name that matches no column is kept as
 * written — the relation graph check reports it at register().
 */
function referencedByColumnName(
  joinColumns: readonly JoinColumnRef[],
  columns: readonly ColumnMetadata[],
): JoinColumnRef[] {
  return joinColumns.map((ref) => {
    if (!ref.referencedColumn) return ref;
    if (columns.some((col) => col.name === ref.referencedColumn)) return ref;
    const byProperty = columns.find((col) => col.propertyKey === ref.referencedColumn);
    return byProperty?.name ? { ...ref, referencedColumn: byProperty.name } : ref;
  });
}
