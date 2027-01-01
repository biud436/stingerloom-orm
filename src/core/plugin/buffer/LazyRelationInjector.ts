/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../../utils";
import { MANY_TO_ONE_TOKEN } from "../../../decorators/ManyToOne";
import { ONE_TO_MANY_TOKEN, OneToManyMetadata } from "../../../decorators/OneToMany";
import { ONE_TO_ONE_TOKEN } from "../../../decorators/OneToOne";
import { MANY_TO_MANY_TOKEN } from "../../../decorators/ManyToMany";
import { PluginContext } from "../PluginContext";
import { IdentityMapManager, EntityInstance, type ForeignKeyField } from "./IdentityMapManager";
import { joinTableOf, resolveFkColumn } from "./CollectionTracker";
import { injectLazyProxy, markUnloaded, suppressUnhandledRejection } from "../../LazyLoader";
import { relationKeyProperties } from "../../relationKeys";
import type { ManyToOneMetadata } from "../../../decorators/ManyToOne";
import type { OneToOneMetadata } from "../../../decorators/OneToOne";
import type { ManyToManyMetadata } from "../../../decorators/ManyToMany";
import { MetadataContext } from "../../../metadata/MetadataContext";
import { runInternalQuery } from "../../entity-manager/internal-query";

/**
 * Callback to resolve identity map membership for loaded entities.
 * Returns the existing tracked instance if one exists, otherwise tracks the new one.
 */
export type ResolveIdentityFn = (entityClass: ClazzType<any>, instance: EntityInstance) => EntityInstance;

/**
 * Callback fired when a lazy O2M/M2M collection proxy first materializes,
 * so the buffer can capture the loaded items as a change-tracking baseline.
 */
export type CollectionMaterializedFn = (instance: EntityInstance, propertyKey: string) => void;

/**
 * Callback fired when a lazy inverse-side `@OneToOne` loads, with the row
 * found (undefined when there is none).
 */
export type CounterpartLoadedFn = (
  instance: EntityInstance,
  propertyKey: string,
  value: EntityInstance | undefined,
) => void;

/**
 * "Is this relation property already loaded or proxied?" — decided WITHOUT
 * reading the property. A raw `instance[key] !== undefined` check fires any
 * previously injected lazy getter (a hidden query on re-injection). An own
 * accessor means a proxy is already installed; an own data property counts
 * only when it holds a value. Prototype getters (user-defined) are read as
 * before — they are the user's code, not a lazy loader.
 */
function isRelationOccupied(instance: any, propertyKey: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(instance, propertyKey);
  if (!desc) return instance[propertyKey] !== undefined;
  if (!("value" in desc)) return true;
  return desc.value !== undefined;
}

/**
 * Reads the key `instance` holds for `relation`, with the property it is
 * under. The relation property itself is left out: the proxy sits there once
 * injected, and reading it would re-enter the getter.
 */
function heldKeyReader(
  instance: EntityInstance,
  entityClass: ClazzType<any>,
  relation: string,
  rel: Parameters<typeof relationKeyProperties>[2],
): () => { property: string; value: unknown } | undefined {
  const properties = relationKeyProperties(entityClass, relation, rel).filter((property) => property !== relation);
  return () => {
    for (const property of properties) {
      const value = instance[property];
      if (value !== undefined && value !== null) return { property, value };
    }
    return undefined;
  };
}

/**
 * Injects lazy-loading proxies on unloaded relation properties.
 *
 * When a proxied property is accessed:
 * - First access returns a Promise that loads from DB.
 * - After resolution, the property is replaced with the actual value.
 * - Loaded entities are registered in the buffer's Identity Map.
 *
 * Supports: @ManyToOne, @OneToMany, @OneToOne, @ManyToMany
 */
export class LazyRelationInjector {
  private readonly ctx: PluginContext;
  private readonly idMap: IdentityMapManager;
  private readonly resolveIdentity: ResolveIdentityFn;
  private readonly onCollectionMaterialized?: CollectionMaterializedFn;
  private readonly onCounterpartLoaded?: CounterpartLoadedFn;
  /** The instances that got lazy relations, each with what hydrates it if it is a stub. */
  private readonly injected = new WeakMap<EntityInstance, (() => Promise<void>) | undefined>();

  constructor(
    ctx: PluginContext,
    idMap: IdentityMapManager,
    resolveIdentity: ResolveIdentityFn,
    onCollectionMaterialized?: CollectionMaterializedFn,
    onCounterpartLoaded?: CounterpartLoadedFn,
  ) {
    this.ctx = ctx;
    this.idMap = idMap;
    this.resolveIdentity = resolveIdentity;
    this.onCollectionMaterialized = onCollectionMaterialized;
    this.onCounterpartLoaded = onCounterpartLoaded;
  }

  /**
   * Inject lazy-loading proxies on all relation properties of an instance.
   *
   * @param hydrateStub — provided for a PK-only getReference() stub. A stub
   *   carries no FK values, so FK-dependent relations (@ManyToOne / owning
   *   @OneToOne) cannot resolve their target eagerly; with this callback the
   *   proxy hydrates the stub's own row first, then chains into the normal
   *   relation load. Without it, FK-less properties are simply skipped.
   */
  injectLazyRelations(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    hydrateStub?: () => Promise<void>,
  ): void {
    this.injected.set(instance, hydrateStub);
    this.injectLazyManyToOne(instance, entityClass, hydrateStub);
    this.injectLazyOneToMany(instance, entityClass);
    this.injectLazyOneToOne(instance, entityClass, hydrateStub);
    this.injectLazyManyToMany(instance, entityClass);
  }

  /**
   * Makes `relations` of `instance` unloaded again. They load on their next
   * access if the instance came with lazy relations, and are unset otherwise.
   */
  unload(instance: EntityInstance, entityClass: ClazzType<any>, relations: readonly string[]): void {
    if (relations.length === 0) return;
    for (const relation of relations) delete instance[relation];
    if (this.injected.has(instance)) {
      this.injectLazyRelations(instance, entityClass, this.injected.get(instance));
    }
  }

  /** As {@link unload}, for an instance that may have got its accessors elsewhere. Those stay. */
  reload(instance: EntityInstance, relations: readonly string[]): void {
    if (!this.injected.has(instance)) return;
    this.unload(instance, instance.constructor as ClazzType<any>, relations);
  }

  /**
   * @ManyToOne lazy: access `instance.author` -> loads Author by FK value.
   */
  private injectLazyManyToOne(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    hydrateStub?: () => Promise<void>,
  ): void {
    const meta: ManyToOneMetadata<any>[] =
      Reflect.getMetadata(MANY_TO_ONE_TOKEN, entityClass) ?? [];

    for (const rel of meta) {
      // Skip if already loaded or proxied
      if (isRelationOccupied(instance, rel.columnName)) continue;

      const keyFields = this.compositeKeyFields(entityClass, rel.columnName);
      if (keyFields) {
        this.injectLazyCompositeToOne(
          instance, rel.columnName, rel.getMappingEntity() as any as ClazzType<any>, keyFields, hydrateStub,
        );
        continue;
      }

      const field = this.idMap
        .foreignKeyFields(entityClass)
        .find((f) => f.relation === rel.columnName);
      const joinColumn = field?.column ?? rel.joinColumn;
      const readFk = heldKeyReader(instance, entityClass, rel.columnName, { ...rel, joinColumn });
      // A PK-only stub has no FK yet — inject anyway when it can hydrate
      // itself on first access.
      if (!readFk() && !hydrateStub) continue;

      const RelatedEntity = rel.getMappingEntity() as any as ClazzType<any>;
      if (!this.idMap.isRegistered(RelatedEntity)) continue;

      // The target property the FK holds: the referenced column
      // (`references` / @RelationColumn `referencedColumn`), else the single PK.
      const relatedPkCols = this.idMap.getColumnInfo(RelatedEntity).pkColumns;
      const refColumn = field?.references
        ? this.idMap.referencedProperty(field)
        : relatedPkCols.length === 1
          ? relatedPkCols[0]
          : null;
      if (!refColumn) continue;

      // Deferred loads replay the context that hydrated the instance —
      // access-time context may belong to another tenant (or be absent).
      const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
      injectLazyProxy(instance, rel.columnName, async () =>
        MetadataContext.runCaptured(hydrationContext, async () => {
          let fk = readFk();
          if (!fk && hydrateStub) {
            await hydrateStub();
            fk = readFk();
          }
          if (!fk) return undefined;
          const key = this.targetKey(entityClass, fk.property, fk.value, RelatedEntity, refColumn);
          const result = await this.ctx.em.findOne(RelatedEntity, {
            where: { [refColumn]: key } as any,
          });
          if (result) return this.resolveIdentity(RelatedEntity, result);
          return undefined;
        }),
      );
    }
  }

  /**
   * A foreign key that a row of `entityClass` holds under `property`, in the
   * form a condition on `targetProperty` of the related entity takes.
   */
  private targetKey(
    entityClass: ClazzType<any>,
    property: string,
    key: unknown,
    RelatedEntity: ClazzType<any>,
    targetProperty: string,
  ): unknown {
    const convert = this.idMap.keyConversion(entityClass, property, RelatedEntity, targetProperty);
    return convert ? convert(key) : key;
  }

  /**
   * The foreign key fields of `relation` when its key spans several columns
   * (see `ForeignKeyField.keyColumns`); undefined for any other relation.
   */
  private compositeKeyFields(entityClass: ClazzType<any>, relation: string): ForeignKeyField[] | undefined {
    const fields = this.idMap
      .foreignKeyFields(entityClass)
      .filter((field) => field.relation === relation && field.keyColumns);
    return fields.length > 0 ? fields : undefined;
  }

  /**
   * A lazy to-one relation whose key spans several columns: the target is
   * looked up by every column, each read from its field's property when the
   * relation is first accessed. A key with a null part has no target.
   */
  private injectLazyCompositeToOne(
    instance: EntityInstance,
    relation: string,
    RelatedEntity: ClazzType<any>,
    fields: ForeignKeyField[],
    hydrateStub?: () => Promise<void>,
  ): void {
    if (!this.idMap.isRegistered(RelatedEntity)) return;
    const targetProperties = fields.map((field) => this.idMap.referencedProperty(field));
    if (targetProperties.some((property) => !property)) return;

    const keyOf = (): Record<string, unknown> | undefined => {
      const where: Record<string, unknown> = {};
      for (let i = 0; i < fields.length; i++) {
        const value = instance[fields[i].property];
        if (value === undefined || value === null) return undefined;
        where[targetProperties[i]!] = this.targetKey(
          fields[i].entity, fields[i].property, value, RelatedEntity, targetProperties[i]!,
        );
      }
      return where;
    };
    // A PK-only stub has no key yet — inject anyway when it can hydrate
    // itself on first access.
    if (!keyOf() && !hydrateStub) return;

    const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
    injectLazyProxy(instance, relation, async () =>
      MetadataContext.runCaptured(hydrationContext, async () => {
        let where = keyOf();
        if (!where && hydrateStub) {
          await hydrateStub();
          where = keyOf();
        }
        if (!where) return undefined;
        const result = await this.ctx.em.findOne(RelatedEntity, { where } as any);
        if (result) return this.resolveIdentity(RelatedEntity, result);
        return undefined;
      }),
    );
  }

  /**
   * @OneToMany lazy: access `instance.comments` -> loads Comment[] by FK.
   */
  private injectLazyOneToMany(instance: EntityInstance, entityClass: ClazzType<any>): void {
    const meta: OneToManyMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_MANY_TOKEN, entityClass) ?? [];

    for (const rel of meta) {
      if (isRelationOccupied(instance, rel.propertyKey)) continue;

      const ChildEntity = rel.getRelatedEntity();
      if (!this.idMap.isRegistered(ChildEntity)) continue;

      // A key over several columns: the children holding every column of it.
      const parts = this.idMap.oneToManyKeyParts(entityClass, ChildEntity, rel.mappedBy);
      if (parts) {
        const key = this.idMap.oneToManyCompositeKey(instance, parts);
        if (key) this.injectLazyCollectionProxy(instance, rel.propertyKey, ChildEntity, key);
        continue;
      }

      const field = this.idMap.foreignKeyFields(ChildEntity).find((f) => f.relation === rel.mappedBy);
      const fkColumn = field ? this.idMap.criteriaField(field) : resolveFkColumn(rel, ChildEntity);
      const parentPk = this.idMap.oneToManyParentKey(instance, entityClass, ChildEntity, rel.mappedBy);
      if (parentPk === undefined || parentPk === null) continue;

      this.injectLazyCollectionProxy(instance, rel.propertyKey, ChildEntity, {
        [fkColumn]: this.idMap.carriedKey(ChildEntity, fkColumn, parentPk),
      });
    }
  }

  /**
   * @OneToOne lazy: access `instance.profile` -> loads Profile by FK or inverse lookup.
   */
  private injectLazyOneToOne(
    instance: EntityInstance,
    entityClass: ClazzType<any>,
    hydrateStub?: () => Promise<void>,
  ): void {
    const meta: OneToOneMetadata<any>[] =
      Reflect.getMetadata(ONE_TO_ONE_TOKEN, entityClass) ?? [];

    for (const rel of meta) {
      if (isRelationOccupied(instance, rel.propertyKey)) continue;

      const RelatedEntity = rel.getRelatedEntity();
      if (!this.idMap.isRegistered(RelatedEntity)) continue;

      const keyFields = this.compositeKeyFields(entityClass, rel.propertyKey);
      if (keyFields) {
        this.injectLazyCompositeToOne(instance, rel.propertyKey, RelatedEntity, keyFields, hydrateStub);
        continue;
      }

      const field = this.idMap
        .foreignKeyFields(entityClass)
        .find((f) => f.relation === rel.propertyKey);
      if (field) {
        this.injectLazyOwningOneToOne(instance, rel, RelatedEntity, field, hydrateStub);
      } else if (rel.inverseSide) {
        this.injectLazyInverseOneToOne(instance, rel, RelatedEntity);
      }
    }
  }

  /**
   * The owning side of a OneToOne: the target is looked up by the key this
   * instance holds.
   */
  private injectLazyOwningOneToOne(
    instance: EntityInstance,
    rel: OneToOneMetadata<any>,
    RelatedEntity: ClazzType<any>,
    field: ForeignKeyField,
    hydrateStub?: () => Promise<void>,
  ): void {
    const refProperty = this.idMap.referencedProperty(field);
    if (!refProperty) return;

    const readFk = heldKeyReader(instance, field.entity, rel.propertyKey, { ...rel, joinColumn: field.column });
    // A PK-only stub has no FK yet — inject anyway when it can hydrate
    // itself on first access.
    if (!readFk() && !hydrateStub) return;

    const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
    injectLazyProxy(instance, rel.propertyKey, async () =>
      MetadataContext.runCaptured(hydrationContext, async () => {
        let fk = readFk();
        if (!fk && hydrateStub) {
          await hydrateStub();
          fk = readFk();
        }
        if (!fk) return undefined;
        const result = await this.ctx.em.findOne(RelatedEntity, {
          where: { [refProperty]: this.targetKey(field.entity, fk.property, fk.value, RelatedEntity, refProperty) } as any,
        });
        if (result) return this.resolveIdentity(RelatedEntity, result);
        return undefined;
      }),
    );
  }

  /**
   * The inverse side of a OneToOne: the target is the row whose owning
   * OneToOne (named by `inverseSide`) holds this instance's key, matched on
   * every column of that key.
   */
  private injectLazyInverseOneToOne(
    instance: EntityInstance,
    rel: OneToOneMetadata<any>,
    RelatedEntity: ClazzType<any>,
  ): void {
    const owningFields = this.idMap
      .foreignKeyFields(RelatedEntity)
      .filter((f) => f.relation === rel.inverseSide);
    if (owningFields.length === 0) return;

    const where: Record<string, unknown> = {};
    for (const field of owningFields) {
      const value = this.idMap.referencedKeyOf(instance, field);
      if (value === undefined || value === null) return;
      where[this.idMap.criteriaField(field)] = value;
    }

    const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
    injectLazyProxy(instance, rel.propertyKey, async () =>
      MetadataContext.runCaptured(hydrationContext, async () => {
        const result = await this.ctx.em.findOne(RelatedEntity, { where } as any);
        const related = result ? this.resolveIdentity(RelatedEntity, result) : undefined;
        this.onCounterpartLoaded?.(instance, rel.propertyKey, related);
        return related;
      }),
    );
  }

  /**
   * @ManyToMany lazy: access `instance.tags` -> queries pivot table + loads related entities.
   *
   * Fixed N+1: uses batched IN query instead of loading entities one by one.
   */
  private injectLazyManyToMany(instance: EntityInstance, entityClass: ClazzType<any>): void {
    const meta: ManyToManyMetadata<any>[] =
      Reflect.getMetadata(MANY_TO_MANY_TOKEN, entityClass) ?? [];

    for (const rel of meta) {
      if (isRelationOccupied(instance, rel.propertyKey)) continue;

      const RelatedEntity = rel.getRelatedEntity();
      if (!this.idMap.isRegistered(RelatedEntity)) continue;

      const parentPk = this.idMap.storedPkValue(instance, entityClass);
      if (parentPk === undefined || parentPk === null) continue;

      const joinTable = joinTableOf(rel);
      if (!joinTable) continue;

      this.injectLazyM2MProxy(
        instance, rel.propertyKey, RelatedEntity,
        joinTable.name, joinTable.joinColumn, joinTable.inverseJoinColumn, parentPk,
      );
    }
  }

  /**
   * Inject a lazy collection proxy (for O2M).
   * First access returns a Promise<T[]>; after resolution, the property
   * holds the actual array.
   */
  private injectLazyCollectionProxy(
    instance: EntityInstance,
    propertyKey: string,
    ChildEntity: ClazzType<any>,
    where: Record<string, any>,
  ): void {
    // Deferred loads replay the hydration-time context — see injectLazyManyToOne.
    const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
    let loaded = false;
    let cachedValue: any[] | undefined;
    let loadPromise: Promise<any[] | undefined> | null = null;

    Object.defineProperty(instance, propertyKey, {
      configurable: true,
      // Non-enumerable while unloaded — see injectLazyProxy. Materializing or
      // setting promotes the property to an enumerable own value.
      enumerable: false,
      get: () => {
        if (loaded) return cachedValue;
        // Reuse the in-flight load so concurrent accesses issue one query
        if (!loadPromise) {
          loadPromise = Promise.resolve(
            MetadataContext.runCaptured(hydrationContext, async () => {
              const results = await this.ctx.em.find(ChildEntity, { where: where as any });
              // A setter may have run while the load was in flight — keep its value
              return loaded ? undefined : results.map((r) => this.resolveIdentity(ChildEntity, r));
            }),
          )
            .then(
              (results) => {
                loadPromise = null;
                if (loaded) return cachedValue;
                cachedValue = results;
                loaded = true;
                Object.defineProperty(instance, propertyKey, {
                  configurable: true, enumerable: true, writable: true,
                  value: cachedValue,
                });
                this.onCollectionMaterialized?.(instance, propertyKey);
                return cachedValue;
              },
              (err) => {
                // Clear the in-flight slot so a later access can retry
                loadPromise = null;
                throw err;
              },
            );
          suppressUnhandledRejection(loadPromise);
        }
        return loadPromise;
      },
      set: (value: any) => {
        loaded = true;
        cachedValue = value;
        Object.defineProperty(instance, propertyKey, {
          configurable: true, enumerable: true, writable: true, value,
        });
      },
    });
    markUnloaded(instance, propertyKey);
  }

  /**
   * Inject a lazy M2M proxy that queries the pivot table + loads entities.
   *
   * Fixed N+1: uses a single batched find() with array WHERE instead of
   * N individual findOne() calls.
   */
  private injectLazyM2MProxy(
    instance: EntityInstance,
    propertyKey: string,
    RelatedEntity: ClazzType<any>,
    tableName: string,
    joinColumn: string,
    inverseJoinColumn: string,
    parentPk: any,
  ): void {
    // Deferred loads replay the hydration-time context — see injectLazyManyToOne.
    const hydrationContext = this.idMap.readContext(instance.constructor as ClazzType<any>);
    let loaded = false;
    let cachedValue: any[] | undefined;
    let loadPromise: Promise<any[]> | null = null;

    Object.defineProperty(instance, propertyKey, {
      configurable: true,
      // Non-enumerable while unloaded — see injectLazyProxy. Materializing or
      // setting promotes the property to an enumerable own value.
      enumerable: false,
      get: () => {
        if (loaded) return cachedValue;
        if (loadPromise) return loadPromise;

        const relatedPkCols = this.idMap.getColumnInfo(RelatedEntity).pkColumns;
        if (relatedPkCols.length !== 1) {
          loaded = true;
          cachedValue = [];
          return [];
        }

        const wrappedJoinCol = this.ctx.wrap(joinColumn);
        const wrappedInverseCol = this.ctx.wrap(inverseJoinColumn);
        const relatedPk = relatedPkCols[0];

        loadPromise = Promise.resolve(
          MetadataContext.runCaptured(hydrationContext, async () => {
            const wrappedTable = this.ctx.wrapTable(tableName);
            const rows: any[] = await runInternalQuery(() =>
              this.ctx.em.query(
                `SELECT ${wrappedInverseCol} FROM ${wrappedTable} WHERE ${wrappedJoinCol} = ?`,
                [parentPk],
              ),
            );
            const ids = rows.map((r: any) =>
              this.idMap.carriedKey(RelatedEntity, relatedPk, r[inverseJoinColumn]),
            );
            if (ids.length === 0) return [] as any[];

            // Batched IN query instead of N+1 individual findOne() calls
            const results = await this.ctx.em.find(RelatedEntity, {
              where: { [relatedPk]: ids } as any,
            });
            return results.map((r) => this.resolveIdentity(RelatedEntity, r));
          }),
        ).then((resolvedResults: any[]) => {
          loadPromise = null;
          // A setter may have run while the load was in flight — keep its value
          if (loaded) return cachedValue ?? [];
          cachedValue = resolvedResults;
          loaded = true;
          Object.defineProperty(instance, propertyKey, {
            configurable: true, enumerable: true, writable: true, value: resolvedResults,
          });
          this.onCollectionMaterialized?.(instance, propertyKey);
          return resolvedResults;
        }).catch((err) => {
          // Clear the in-flight slot so a later access can retry. `.catch`
          // (not a second .then argument) because the fulfilled callback is
          // async — its own await can reject too.
          loadPromise = null;
          throw err;
        });
        suppressUnhandledRejection(loadPromise);
        return loadPromise;
      },
      set: (value: any) => {
        loaded = true;
        cachedValue = value;
        Object.defineProperty(instance, propertyKey, {
          configurable: true, enumerable: true, writable: true, value,
        });
      },
    });
    markUnloaded(instance, propertyKey);
  }
}
