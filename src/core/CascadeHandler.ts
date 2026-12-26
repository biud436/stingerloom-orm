/* eslint-disable @typescript-eslint/no-explicit-any */
import { AsyncLocalStorage } from "node:async_hooks";
import { ClazzType } from "../utils";
import { WhereClause } from "../dialects/FindOption";
import { HOOK_TOKEN, HookEvent, HookMetadata } from "../decorators";
import { ColumnMetadata } from "../scanner";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import { hasCascade } from "../types/CascadeType";
import { cachedClassMetadata } from "./cachedClassMetadata";
import {
  RelationMetadataResolver,
  isCompositeJoin,
  type JoinColumnPair,
} from "./RelationMetadataResolver";
import { relationJoinColumns, type JoinColumnRef } from "../decorators/RelationColumn";
import { compositeKeyOf } from "./entity-manager/CompositeKey";
import { EntityManagerInternals } from "./EntityManagerInternals";
import { EntityMetadataNotFoundError } from "../errors/EntityMetadataNotFoundError";
import { TransactionSessionManager } from "../dialects/TransactionSessionManager";
import { runScopeExempt } from "./entity-manager/scope-exemption";
import { rowClassOf } from "./rowClass";
import { statedRelation } from "./LazyLoader";
import { isJoinedChild, redeclaresRootJoinColumn } from "./JoinedChildSource";
import { InheritanceResolver } from "./InheritanceResolver";
import {
  byRowClass,
  carriedKey,
  columnsOf,
  declaredKeyProperty,
  convertsOnReadOnly,
  convertsOnWriteOnly,
  isOtherProperty,
  joinColumnField,
  keyConversion,
  relationKeyProperties,
  rowPropertyOf,
  storedKeyValue,
} from "./relationKeys";
import { restoreOnRollback } from "./entity-manager/rollback-restore";
import {
  foreignKeyValues,
  type FkWriteKeys,
} from "./plugin/buffer/CollectionTracker";

/**
 * What a hard delete still has to do once the parent rows are gone: remove
 * the targets of the cascading owning-side OneToOne relations, whose rows
 * the deleted parents referenced and so could not be deleted before them.
 */
export type AfterParentDelete = () => Promise<void>;

/** {@link FkWriteKeys}, and whether `fkColumn` is a declared property that takes the key alone. */
interface CascadeWriteKeys extends FkWriteKeys {
  declared: boolean;
}

/**
 * A relation whose rows hold the parent's key and so follow the parent
 * through a removal: a OneToMany, or the inverse side of a OneToOne.
 */
interface DependentRelation {
  RelatedEntity: ClazzType<any>;
  /** The join column on the related table that holds the parent's key. */
  fkColumn: string;
  /** The parent column that key is: the primary key unless `references` names another. */
  parentKey?: ColumnMetadata;
  /**
   * For a key over several columns: each join column on the related table
   * with the parent column it holds. `fkColumn` is the first of them.
   */
  pairs?: JoinColumnPair[];
}

/** One column of a key over several columns, with the value a row writes there. */
interface CompositeKeyPart {
  joinColumn: string;
  value: unknown;
}

/** A relation property of a write payload holding a row the write does not persist. */
export interface UnwrittenRelationPayload {
  property: string;
  kind: "ManyToOne" | "OneToMany" | "OneToOne" | "ManyToMany";
}

/**
 * The objects whose save started the cascade the current call runs in,
 * outermost first. An object graph can point back at an ancestor —
 * `user.profile.user === user` with `cascade` on both sides, or a post in
 * `owner.posts` whose `user` is the owner — and following that edge saved
 * the ancestor again, which cascaded to the child again, without end. An
 * object already on the chain is being saved by a caller up the stack, so
 * the cascade leaves it to that caller.
 */
const cascadeChain = new AsyncLocalStorage<ReadonlySet<object>>();

/**
 * The items the `saveMany()` calls around the current one have stored so
 * far, each with the row it was stored as. A row that refers to one of them takes
 * the key from there and does not save it again, which would leave the
 * version and the result the caller gets behind the row. A child of a
 * collection is still updated, since it takes the key of its parent.
 */
const storedBatch = new AsyncLocalStorage<StoredRows>();

/**
 * The rows a `saveMany()` of `items` stored so far, by the object each was
 * given as, with those of the calls around it.
 *
 * Only a cascade of the items takes them for stored. A hook or subscriber
 * that changes one of them and saves it, or a row that refers to it, on its
 * own starts another cascade, and that one writes the change. One that runs
 * inside a cascade of the items still takes them for stored.
 */
class StoredRows {
  private readonly rows = new Map<object, unknown>();
  private readonly items: Set<unknown>;

  constructor(
    items: readonly unknown[],
    private readonly outer?: StoredRows,
  ) {
    this.items = new Set(items);
  }

  add(items: readonly unknown[], rows: readonly unknown[]): void {
    items.forEach((item, i) => this.rows.set(item as object, rows[i]));
  }

  has(item: object): boolean {
    return this.holds(item) || this.outer?.has(item) === true;
  }

  get(item: object): unknown {
    return this.holds(item) ? this.rows.get(item) : this.outer?.get(item);
  }

  private holds(item: object): boolean {
    if (!this.rows.has(item)) return false;
    for (const saved of cascadeChain.getStore() ?? []) {
      if (this.items.has(saved)) return true;
    }
    return false;
  }

  clear(): void {
    this.rows.clear();
    this.items.clear();
  }
}

/** Whether a relation's cascade saves the related row ("insert" | "update"). */
function savesThrough(cascade: Parameters<typeof hasCascade>[0]): boolean {
  return hasCascade(cascade, "insert") || hasCascade(cascade, "update");
}

/**
 * Handler for cascade save/delete operations and lifecycle hooks.
 * Invoked on behalf of EntityManager.
 */
export class CascadeHandler {
  constructor(
    private readonly resolver: RelationMetadataResolver,
    private readonly ctx: EntityManagerInternals,
  ) {}

  /**
   * Runs the lifecycle hooks bound to the given event on the entity instance.
   * Reads @HOOK_TOKEN metadata and invokes the method registered for that event.
   */
  async runHooks<T>(
    entity: ClazzType<T>,
    item: Partial<T> | WhereClause<T>,
    event: HookEvent,
  ): Promise<void> {
    const hooks = cachedClassMetadata<HookMetadata[]>(HOOK_TOKEN, entity);
    if (!hooks || hooks.length === 0) return;

    for (const hook of hooks) {
      if (hook.event !== event) continue;
      const method = (item as any)[hook.methodName];
      if (typeof method === "function") {
        // Pass `item` both as `this` and as the first argument. Decorator hook
        // methods read `this` and ignore the extra arg; decorator-free hook
        // functions (defineEntity `hooks: { beforeInsert: (e) => … }`) can take
        // the entity as a parameter instead of relying on `this`.
        await method.call(item, item);
      }
    }
  }

  /** Whether `entity` has a lifecycle hook for `event`. */
  hasHooks(entity: ClazzType<any>, event: HookEvent): boolean {
    const hooks = cachedClassMetadata<HookMetadata[]>(HOOK_TOKEN, entity);
    return !!hooks && hooks.some((hook) => hook.event === event);
  }

  /**
   * Creates a Proxy that tracks mutations for change detection.
   */
  createProxy<T>(entity: T): T {
    return new Proxy(entity as any, {
      set: (target: any, prop: string, value: any) => {
        target[prop] = value;

        // Add the mutated entity to the dirty Set.
        this.ctx.markDirty(target);
        return true;
      },
    });
  }

  /**
   * On save, recursively persists the dependents of the saved row whose
   * cascade includes "insert" | "update": the children of each OneToMany
   * and the entity on the inverse side of each OneToOne. Each gets the
   * parent's key in its join column first. Then each ManyToMany links the
   * rows of its collection, saving them first (see {@link cascadeSaveManyToMany}).
   *
   * Runs scope-exempt: the child saves go through the public `ctx.save`
   * facade (kept so test spies / plugin wrappers observe them), but a cascade
   * target may legitimately sit outside a scoped EM's `entities` array.
   */
  async cascadeSaveOneToMany<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    savedParentId: any,
    session?: TransactionSessionManager,
  ): Promise<void> {
    // Most entities cascade nothing; skip the chain and scope wrappers,
    // which each enter an AsyncLocalStorage context, on every save.
    if (!this.savesDependentRows(entity)) return;
    return CascadeHandler.withinChain(item, () =>
      runScopeExempt(() =>
        this.cascadeSaveOneToManyInner(entity, item, savedParentId, session),
      ),
    );
  }

  /**
   * Whether saving `entity` can save a row that depends on it: a OneToMany,
   * an inverse-side OneToOne or a ManyToMany whose cascade includes
   * "insert" | "update". Without one, {@link cascadeSaveOneToMany} writes
   * nothing.
   */
  private savesDependentRows(entity: ClazzType<any>): boolean {
    return (
      this.resolver.resolveOneToManyMetadata(entity).some((rel) => savesThrough(rel.cascade)) ||
      this.resolver
        .resolveOneToOneMetadata(entity)
        .some((rel) => !rel.joinColumn && !!rel.inverseSide && savesThrough(rel.option?.cascade)) ||
      this.resolver.resolveManyToManyMetadata(entity).some((rel) => savesThrough(rel.cascade))
    );
  }

  /**
   * Whether saving `entity` can save a row it references: a ManyToOne or an
   * owning-side OneToOne whose cascade includes "insert" | "update". Without
   * one, {@link cascadeSaveManyToOne} writes nothing.
   */
  savesReferencedRows(entity: ClazzType<any>): boolean {
    return (
      this.resolver.resolveManyToOneMetadata(entity).some((rel) => savesThrough(rel.option?.cascade)) ||
      this.resolver
        .resolveOneToOneMetadata(entity)
        .some((rel) => !!rel.joinColumn && savesThrough(rel.option?.cascade))
    );
  }

  /**
   * The relation properties of write payloads that hold a row the write
   * will not persist: a related object missing its primary key value — a
   * new row, which only the save cascade inserts — under a relation whose
   * cascade does not save (no "insert" / "update"), or under any relation
   * when the calling method does not cascade (`cascades: false`). An object
   * that carries its key refers to an existing row (a loaded relation, the
   * row a ManyToOne points at) and is not reported, nor is an object being
   * saved further up the cascade.
   */
  unwrittenRelationPayloads<T>(
    entity: ClazzType<T>,
    items: readonly unknown[],
    cascades: boolean,
  ): UnwrittenRelationPayload[] {
    const saves = (cascade: Parameters<typeof hasCascade>[0]) =>
      cascades && (hasCascade(cascade, "insert") || hasCascade(cascade, "update"));

    const relations: Array<UnwrittenRelationPayload & { readTarget: () => unknown; many: boolean }> = [];
    for (const rel of this.resolver.resolveOneToManyMetadata(entity)) {
      if (saves(rel.cascade)) continue;
      relations.push({ property: rel.propertyKey, kind: "OneToMany", readTarget: () => rel.getRelatedEntity(), many: true });
    }
    for (const rel of this.resolver.resolveManyToOneMetadata(entity)) {
      if (saves(rel.option?.cascade)) continue;
      relations.push({ property: rel.columnName, kind: "ManyToOne", readTarget: () => rel.getMappingEntity(), many: false });
    }
    for (const rel of this.resolver.resolveOneToOneMetadata(entity)) {
      // Neither side named: no cascade ever writes through it.
      if (!rel.joinColumn && !rel.inverseSide) continue;
      if (saves(rel.option?.cascade)) continue;
      relations.push({ property: rel.propertyKey, kind: "OneToOne", readTarget: () => rel.getRelatedEntity(), many: false });
    }
    for (const rel of this.resolver.resolveManyToManyMetadata(entity)) {
      if (saves(rel.cascade)) continue;
      relations.push({ property: rel.propertyKey, kind: "ManyToMany", readTarget: () => rel.getRelatedEntity(), many: true });
    }
    if (relations.length === 0) return [];

    const found: UnwrittenRelationPayload[] = [];
    for (const { property, kind, readTarget, many } of relations) {
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const value = statedRelation(item, property);
        const rows = many ? (Array.isArray(value) ? value : []) : [value];
        if (rows.some((row) => this.isNewRow(row, readTarget))) {
          found.push({ property, kind });
          break;
        }
      }
    }
    return found;
  }

  /** A plain related object with a primary key value missing. */
  private isNewRow(row: unknown, readTarget: () => unknown): boolean {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    if (CascadeHandler.isAncestor(row)) return false;
    let target: unknown;
    try {
      target = readTarget();
    } catch {
      return false;
    }
    if (typeof target !== "function") return false;
    const keys = (this.resolver.resolveEntityMetadata(target as ClazzType<any>)?.columns ?? [])
      .filter((col) => col.options?.primary)
      .map((col) => col.propertyKey ?? col.name);
    if (keys.length === 0) return false;
    return keys.some((key) => {
      const value = (row as Record<string, unknown>)[key];
      return value === undefined || value === null;
    });
  }

  /** Runs `run` with `item` added to the cascade chain — see {@link cascadeChain}. */
  private static withinChain<R>(item: unknown, run: () => Promise<R>): Promise<R> {
    if (!item || typeof item !== "object") return run();
    const current = cascadeChain.getStore();
    if (current?.has(item)) return run();
    const next = new Set(current ?? []);
    next.add(item);
    return cascadeChain.run(next, run);
  }

  /** The transaction a cascade write runs in: the one passed, else the ambient one. */
  private sessionOf(
    session?: TransactionSessionManager,
  ): TransactionSessionManager | undefined {
    return session ?? this.ctx.ambientSession();
  }

  /** Whether `value` is being saved by a caller up the cascade. */
  private static isAncestor(value: unknown): boolean {
    return !!value && typeof value === "object" && cascadeChain.getStore()?.has(value) === true;
  }

  /** Runs `run`, the cascades of `items`, which one INSERT just stored as `rows` — see {@link storedBatch}. */
  async withinStoredBatch<R>(
    entity: ClazzType<any>,
    items: readonly unknown[],
    rows: readonly unknown[],
    run: () => Promise<R>,
  ): Promise<R> {
    if (!this.savesDependentRows(entity)) return run();
    return this.collectingStored(items, (add) => {
      add(items, rows);
      return run();
    });
  }

  /**
   * Runs `run`, a save of `items` that reports the rows it stores as it
   * goes. A cascade of a later item that reaches one of them leaves it alone.
   */
  async collectingStored<R>(
    items: readonly unknown[],
    run: (add: (items: readonly unknown[], rows: readonly unknown[]) => void) => Promise<R>,
  ): Promise<R> {
    const stored = new StoredRows(items, storedBatch.getStore());
    try {
      return await storedBatch.run(stored, () => run((items, rows) => stored.add(items, rows)));
    } finally {
      // Work a hook started without awaiting it keeps the context.
      stored.clear();
    }
  }

  /** Whether `value` is saved up the stack or stored already, so a cascade that reaches it leaves it alone. */
  private static isSavedElsewhere(value: object): boolean {
    return CascadeHandler.isAncestor(value) || storedBatch.getStore()?.has(value) === true;
  }

  /**
   * The value the children of a OneToMany write in their join column: the
   * saved parent's primary key, or — when the owning ManyToOne names another
   * column (`references`) — the parent's value of that column, as the
   * database holds it. A key that only the database knows is refused: the
   * children would be stored without their parent.
   */
  private referencedParentValue(
    entity: ClazzType<any>,
    item: unknown,
    rel: { propertyKey: string },
    references: string | undefined,
    savedParentId: unknown,
  ): unknown {
    const key = this.resolver.resolveReferencedColumn(references, entity);
    if (!key) return savedParentId;
    const property = key.propertyKey ?? key.name;
    const value = key.options?.primary
      ? savedParentId
      : storedKeyValue(key, (item as Record<string, unknown>)[property]);
    if (value === undefined || value === null) {
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `Cannot cascade ${entity.name}.${rel.propertyKey}: its rows reference ${entity.name}.${property}, which the saved ${entity.name} does not state.`,
        `Include "${property}" in the ${entity.name} being saved.`,
      );
    }
    return value;
  }

  /**
   * The values the rows of a relation over several columns write in their
   * join columns: the saved parent's value of each column the key
   * references, as the database holds it. The parent's first key column takes
   * `savedParentId` when the item does not state it yet, since a generated
   * key that a `from` transformer alone changes is written back onto the
   * item after the cascade.
   */
  private compositeParentKey(
    entity: ClazzType<any>,
    item: unknown,
    relationName: string,
    pairs: readonly JoinColumnPair[],
    savedParentId: unknown,
  ): CompositeKeyPart[] {
    const firstKey = this.resolver
      .resolveEntityMetadata(entity)
      ?.columns.find((col: ColumnMetadata) => col.options?.primary);
    return pairs.map(({ joinColumn, referenced }) => {
      const property = referenced.propertyKey ?? referenced.name;
      let value = storedKeyValue(referenced, (item as Record<string, unknown>)[property]);
      if ((value === undefined || value === null) && referenced.name === firstKey?.name) {
        value = savedParentId;
      }
      if (value === undefined || value === null) {
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `Cannot cascade ${entity.name}.${relationName}: its rows reference ${entity.name}.${property}, which the saved ${entity.name} does not state.`,
          `Include "${property}" in the ${entity.name} being saved.`,
        );
      }
      return { joinColumn, value };
    });
  }

  /**
   * Writes a key over several columns onto a row about to be saved, each
   * column under the property the row carries it by (see
   * `joinColumnProperty`). The write paths read such a key there when the
   * row's relation property holds no related instance with its key.
   *
   * `relation` is the row's relation that holds the key. A column it shares
   * with the row's primary key or another relation must already agree with
   * the key, or the cascade would move the row (see
   * `RelationMetadataResolver.assertSharedKeyAgrees`).
   */
  private assignCompositeKey(
    target: Record<string, unknown>,
    Entity: ClazzType<any>,
    key: readonly CompositeKeyPart[],
    relation: string,
  ): void {
    const rel = this.resolver
      .resolveForeignKeyRelations(Entity)
      .find((candidate) => candidate.propertyKey === relation);
    if (rel?.sharedColumns) {
      for (const { joinColumn, value } of key) {
        const part = rel.joinColumns.findIndex((col) => col.name === joinColumn);
        this.resolver.assertSharedKeyAgrees(rel, part, value, target);
      }
    }
    for (const { joinColumn, value } of key) {
      target[this.resolver.joinColumnProperty(Entity, joinColumn)] = this.carriedKey(Entity, joinColumn, value);
    }
  }

  /**
   * What writes the key of `item`, the saved parent, onto a row of
   * `rowClass` that a cascade through `rel` is about to save. `owning` is
   * the relation of that row that holds the key, and `relation` its name.
   * Null when the columns of the two sides do not pair up.
   *
   * The row's own write reads the key from the relation object, the
   * `${relation}Id` shadow or an explicit `option.fkProperty`, never from
   * the raw join column, so each of them is written along with the column.
   * The WriteBuffer cascade derives the same keys (CollectionTracker).
   */
  private parentKeyWriter(
    entity: ClazzType<any>,
    item: unknown,
    rel: { propertyKey: string },
    savedParentId: unknown,
    rowClass: ClazzType<any>,
    relation: string,
    owning:
      | {
          joinColumn?: string;
          references?: string;
          joinColumns?: JoinColumnRef[];
          option?: { fkProperty?: string };
        }
      | undefined,
  ): ((row: Record<string, unknown>) => void) | null {
    if (owning && isCompositeJoin(owning)) {
      const pairs = this.resolver.resolveJoinColumnPairs(owning, entity);
      if (!pairs) return null;
      const key = this.compositeParentKey(entity, item, rel.propertyKey, pairs, savedParentId);
      return (row) => this.assignCompositeKey(row, rowClass, key, relation);
    }
    const parentKey = this.referencedParentValue(entity, item, rel, owning?.references, savedParentId);
    return this.foreignKeyWriter(rowClass, this.writeKeysOf(rowClass, relation, owning), parentKey);
  }

  /** Writes the key `stored` onto a row of `entity` under the names `keys` gives. */
  private foreignKeyWriter(
    entity: ClazzType<any>,
    keys: CascadeWriteKeys,
    stored: unknown,
  ): (row: Record<string, unknown>) => void {
    const carried = this.carriedForeignKey(entity, keys, stored);
    if (!keys.declared) return (row) => void Object.assign(row, carried);
    // A read puts the key into the declared property alone. Another name of
    // it counts where the caller stated a key under it, which save() may read.
    const { [keys.fkColumn]: key, ...others } = carried;
    return (row) => {
      row[keys.fkColumn] = key;
      for (const [name, value] of Object.entries(others)) {
        if (row[name] !== undefined) row[name] = value;
      }
    };
  }

  private async cascadeSaveOneToManyInner<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    savedParentId: any,
    session?: TransactionSessionManager,
  ): Promise<void> {
    const oneToManyMeta = this.resolver.resolveOneToManyMetadata(entity);

    for (const rel of oneToManyMeta) {
      const children: any = statedRelation(item, rel.propertyKey);
      if (!children || !Array.isArray(children) || children.length === 0)
        continue;

      const RelatedEntity = rel.getRelatedEntity();

      // Only proceed when cascade includes "insert" or "update".
      if (
        !hasCascade(rel.cascade, "insert") &&
        !hasCascade(rel.cascade, "update")
      )
        continue;

      // A child may be of a subclass, which can declare the relation or its
      // join column under another property.
      const keyWriterOf = byRowClass(RelatedEntity, (rowClass) => {
        const owning = this.resolver
          .resolveManyToOneMetadata(rowClass)
          .find((m) => m.columnName === rel.mappedBy);
        return this.parentKeyWriter(entity, item, rel, savedParentId, rowClass, rel.mappedBy, owning);
      });

      for (const child of children) {
        if (CascadeHandler.isAncestor(child)) continue;
        const assignKey = keyWriterOf(child);
        if (!assignKey) continue;
        // The FK goes onto the caller's object before the child's own save
        // takes its snapshot, so it is restored on rollback from here.
        await restoreOnRollback(this.sessionOf(session), [child], async () => {
          // Set the FK to the parent's key.
          assignKey(child);
          if (session) {
            await this.ctx.saveWithSession(RelatedEntity, child, session);
          } else {
            await this.ctx.save(RelatedEntity, child);
          }
        });
      }
    }

    // Inverse-side OneToOne: the counterpart holds the key, like a child.
    for (const rel of this.resolver.resolveOneToOneMetadata(entity)) {
      if (rel.joinColumn || !rel.inverseSide) continue;
      if (
        !hasCascade(rel.option?.cascade, "insert") &&
        !hasCascade(rel.option?.cascade, "update")
      )
        continue;
      const counterpart: any = statedRelation(item, rel.propertyKey);
      if (!counterpart || typeof counterpart !== "object") continue;
      if (CascadeHandler.isAncestor(counterpart)) continue;

      const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
      const rowClass = rowClassOf(RelatedEntity, counterpart);
      const owner = this.owningOneToOneFor(rowClass, rel.inverseSide);
      if (!owner?.joinColumn) continue;

      const assignKey = this.parentKeyWriter(entity, item, rel, savedParentId, rowClass, owner.propertyKey, owner);
      if (!assignKey) continue;
      await restoreOnRollback(this.sessionOf(session), [counterpart], async () => {
        assignKey(counterpart);
        if (session) {
          await this.ctx.saveWithSession(RelatedEntity, counterpart, session);
        } else {
          await this.ctx.save(RelatedEntity, counterpart);
        }
      });
    }

    await this.cascadeSaveManyToMany(entity, item, savedParentId, session);
  }

  /**
   * The ManyToMany part of the save cascade, for a relation whose cascade
   * includes "insert" | "update", on either side: each row of the collection
   * is saved (a new one inserted, its key written back onto the object),
   * then linked to the saved row in the join table. A bare key is linked as
   * it is. A link already there is left alone, and a row left out of the
   * collection stays linked: the cascade only adds links.
   */
  private async cascadeSaveManyToMany<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
    savedParentId: unknown,
    session?: TransactionSessionManager,
  ): Promise<void> {
    for (const rel of this.resolver.resolveManyToManyMetadata(entity)) {
      if (
        !hasCascade(rel.cascade, "insert") &&
        !hasCascade(rel.cascade, "update")
      )
        continue;
      const rows: any = statedRelation(item, rel.propertyKey);
      if (!Array.isArray(rows) || rows.length === 0) continue;

      const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
      const relatedPk = this.resolver
        .resolveEntityMetadata(RelatedEntity)
        ?.columns.find((col: ColumnMetadata) => col.options?.primary);
      if (!relatedPk) continue;
      const key = relatedPk.propertyKey ?? relatedPk.name;
      const parentKey = this.referencedParentValue(entity, item, rel, undefined, savedParentId);

      for (const row of rows) {
        if (row !== null && typeof row === "object") {
          // A row saved up the stack may have no key yet; its own cascade
          // then links it once it has one.
          if (!CascadeHandler.isSavedElsewhere(row)) {
            await restoreOnRollback(this.sessionOf(session), [row], async () => {
              const saved = session
                ? await this.ctx.saveWithSession(RelatedEntity, row, session)
                : await this.ctx.save(RelatedEntity, row);
              if (row[key] === undefined || row[key] === null) {
                row[key] = (saved as any)[key];
              }
              this.assertSavedKey(entity, rel.propertyKey, RelatedEntity, relatedPk, row[key]);
            });
          }
        }
        const relatedId =
          row !== null && typeof row === "object" ? storedKeyValue(relatedPk, row[key]) : row;
        if (relatedId === undefined || relatedId === null) continue;
        await this.ctx.linkManyToMany(
          entity,
          parentKey,
          rel.propertyKey,
          relatedId,
          this.sessionOf(session),
        );
      }
    }
  }

  /** The owning-side OneToOne of `entity` named `propertyKey`, if declared. */
  private owningOneToOneFor(entity: ClazzType<any>, propertyKey: string) {
    return this.resolver
      .resolveOneToOneMetadata(entity)
      .find((r) => r.propertyKey === propertyKey && !!r.joinColumn);
  }

  /**
   * On save, first persists the entities the row references whose cascade
   * includes "insert" | "update": the target of each ManyToOne and of each
   * owning-side OneToOne, so their keys exist before the row's join columns
   * are written. Runs scope-exempt — see {@link cascadeSaveOneToMany}.
   */
  async cascadeSaveManyToOne<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
  ): Promise<void> {
    // See cascadeSaveOneToMany.
    if (!this.savesReferencedRows(entity)) return;
    return CascadeHandler.withinChain(item, () =>
      runScopeExempt(() => this.cascadeSaveManyToOneInner(entity, item)),
    );
  }

  private async cascadeSaveManyToOneInner<T>(
    entity: ClazzType<T>,
    item: Partial<T>,
  ): Promise<void> {
    const manyToOneRelations = this.resolver.resolveManyToOneMetadata(entity);

    for (const rel of manyToOneRelations) {
      const relatedValue: any = statedRelation(item, rel.columnName);
      if (!relatedValue || typeof relatedValue !== "object") continue;
      // The parent is being saved up the stack; it writes this row's key
      // through its own cascade.
      if (CascadeHandler.isAncestor(relatedValue)) continue;

      if (
        !hasCascade(rel.option?.cascade, "insert") &&
        !hasCascade(rel.option?.cascade, "update")
      )
        continue;

      const RelatedEntity = rel.getMappingEntity() as ClazzType<any>;
      const saved =
        storedBatch.getStore()?.get(relatedValue) ??
        (await this.saveReferenced(RelatedEntity, relatedValue));

      // Assign the saved parent's key — the column the join column
      // references — to the FK column.
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) {
        throw new EntityMetadataNotFoundError(RelatedEntity.name);
      }
      if (isCompositeJoin(rel)) {
        const pairs = this.resolver.resolveJoinColumnPairs(rel, RelatedEntity) ?? [];
        const key = pairs
          .map(({ joinColumn, referenced }) => ({
            joinColumn,
            value: storedKeyValue(referenced, (saved as any)[referenced.propertyKey ?? referenced.name]),
          }))
          .filter(({ value }) => value !== undefined && value !== null);
        this.assignCompositeKey(item as Record<string, unknown>, entity, key, rel.columnName);
        continue;
      }
      const relatedPk = this.resolver.resolveReferencedColumn(rel.references, RelatedEntity);
      if (relatedPk && rel.joinColumn) {
        const property = relatedPk.propertyKey ?? relatedPk.name;
        if (relatedPk.options?.primary) {
          this.assertSavedKey(entity, rel.columnName, RelatedEntity, relatedPk, relatedValue[property]);
        }
        const key = storedKeyValue(relatedPk, (saved as any)[property]);
        const fkKeys = this.writeKeysOf(entity, rel.columnName, rel);
        const stated = relatedValue[property] !== undefined && relatedValue[property] !== null;
        if (!stated && !convertsOnReadOnly(relatedPk)) {
          // A referenced column the database filled, such as a default. The
          // parent does not state it, so the write reads it from the row.
          this.foreignKeyWriter(entity, fkKeys, key)(item as Record<string, unknown>);
        } else {
          (item as any)[fkKeys.fkColumn] = this.carriedKey(entity, fkKeys.fkColumn, key);
        }
      }
    }

    // Owning-side OneToOne: the row's join column takes the saved target's
    // key, read from the target instance the row still holds.
    for (const rel of this.resolver.resolveOneToOneMetadata(entity)) {
      if (!rel.joinColumn) continue;
      if (
        !hasCascade(rel.option?.cascade, "insert") &&
        !hasCascade(rel.option?.cascade, "update")
      )
        continue;
      const target: any = statedRelation(item, rel.propertyKey);
      if (!target || typeof target !== "object") continue;
      if (CascadeHandler.isSavedElsewhere(target)) continue;

      const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
      await this.saveReferenced(RelatedEntity, target);
      for (const relatedPk of this.keyColumnsOf(RelatedEntity)) {
        const key = target[relatedPk.propertyKey ?? relatedPk.name];
        this.assertSavedKey(entity, rel.propertyKey, RelatedEntity, relatedPk, key);
      }
    }
  }

  private keyColumnsOf(entity: ClazzType<any>): ColumnMetadata[] {
    const columns: ColumnMetadata[] = this.resolver.resolveEntityMetadata(entity)?.columns ?? [];
    return columns.filter((col) => col.options?.primary);
  }

  /**
   * Saves a row that the row being saved references, and completes the key on
   * `target`, where the referencing INSERT reads it: save() does not set
   * every key the database or a relation gave.
   */
  private async saveReferenced(RelatedEntity: ClazzType<any>, target: any): Promise<any> {
    return restoreOnRollback(this.sessionOf(), [target], async () => {
      const saved: any = await this.ctx.save(RelatedEntity, target);
      for (const col of this.keyColumnsOf(RelatedEntity)) {
        const property = col.propertyKey ?? col.name;
        if (target[property] == null && saved[property] != null) {
          target[property] = saved[property];
        }
      }
      return saved;
    });
  }

  /**
   * Refuses to go on with a row whose cascade saved a related row the
   * database gave a key that the server does not report: the join column
   * would be NULL, or the link in the join table missing.
   */
  private assertSavedKey(
    entity: ClazzType<any>,
    relation: string,
    RelatedEntity: ClazzType<any>,
    keyColumn: ColumnMetadata,
    key: unknown,
  ): void {
    if (key !== undefined && key !== null) return;
    const property = keyColumn.propertyKey ?? keyColumn.name;
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `Cannot cascade ${entity.name}.${relation}: the database gave the saved ${RelatedEntity.name} its ${property}, and this server does not report it.`,
      `Set "${property}" on the ${RelatedEntity.name} before saving.`,
    );
  }

  /**
   * On delete, first removes the dependents whose cascade includes "delete"
   * (or "remove") — OneToMany children and inverse-side OneToOne
   * counterparts — selecting only parent PKs and issuing one batched DELETE
   * per relation.
   *
   * The targets of cascading owning-side OneToOne relations are referenced
   * by the parent rows and can only go once those are deleted: their keys
   * are read here and the returned {@link AfterParentDelete} deletes them —
   * the caller runs it right after the parent statement. Undefined when no
   * such relation applies.
   */
  async cascadeDeleteOneToMany<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    ownTable = false,
  ): Promise<AfterParentDelete | undefined> {
    // Scope-exempt — see cascadeSaveOneToMany.
    return runScopeExempt(async () => {
      await this.cascadeRemoveOneToMany(entity, criteria, "delete", ownTable);
      const owned = await this.collectOwnedTargets(entity, criteria, "delete", ownTable);
      if (owned.length === 0) return undefined;
      return () =>
        runScopeExempt(async () => {
          for (const { RelatedEntity, criteria: targetCriteria } of owned) {
            await this.ctx.delete(RelatedEntity, targetCriteria);
          }
        });
    });
  }

  /**
   * On softDelete, first trashes the children of OneToMany relations whose
   * cascade includes "delete" (or "remove") — the soft-delete counterpart of
   * {@link cascadeDeleteOneToMany}. A child entity without `@DeletedAt` has no
   * soft-delete to cascade to and is skipped; `cascade: ["remove"]` only hard
   * deletes it under `delete()`.
   */
  async cascadeSoftDeleteOneToMany<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<void> {
    return runScopeExempt(async () => {
      await this.cascadeRemoveOneToMany(entity, criteria, "softDelete");
      await this.removeOwnedTargets(entity, criteria, "softDelete");
    });
  }

  /**
   * On restore, revives the children the parent's softDelete cascaded to —
   * the inverse of {@link cascadeSoftDeleteOneToMany}. Only children of
   * parents that are currently soft-deleted are touched, so restoring a
   * criteria that also matches live parents does not revive children those
   * parents trashed on their own.
   */
  async cascadeRestoreOneToMany<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
  ): Promise<void> {
    return runScopeExempt(async () => {
      await this.cascadeRemoveOneToMany(entity, criteria, "restore");
      await this.removeOwnedTargets(entity, criteria, "restore");
    });
  }

  /**
   * The shared cascade of the three removal operations over the parent's
   * dependents (see {@link cascadingDependents}): resolve the parents the
   * criteria names (PK only — see {@link removedParentKeys}), then issue the
   * same operation on every dependent with one `WHERE fk IN (...)` per
   * relation, through the public ctx method, which cascades further down and
   * fires the dependent's own events.
   */
  private async cascadeRemoveOneToMany<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    mode: "delete" | "softDelete" | "restore",
    ownTable = false,
  ): Promise<void> {
    // A soft-delete cascade needs a soft-deletable dependent.
    const dependents = this.cascadingDependents(entity).filter(
      (dep) => mode === "delete" || !!this.resolver.getDeletedAtColumn(dep.RelatedEntity),
    );
    if (dependents.length === 0) return;

    // Each parent column a dependent's join columns hold. removedParentKeys
    // reads the first primary key column in any case.
    const keyColumns = dependents
      .flatMap((dep) => (dep.pairs ? dep.pairs.map((pair) => pair.referenced) : [dep.parentKey]))
      .filter((col): col is ColumnMetadata => !!col);
    const removed = await this.removedParentKeys(entity, criteria, mode, keyColumns, ownTable);
    if (removed.length === 0) return;

    for (const { RelatedEntity, fkColumn, parentKey, pairs } of dependents) {
      if (pairs) {
        const childCriteria = CascadeHandler.compositeCriteria(
          pairs.map((pair) => this.criteriaField(RelatedEntity, pair.joinColumn)),
          removed.map((row) =>
            pairs.map(({ joinColumn, referenced }) =>
              this.keyInColumn(entity, referenced, row, RelatedEntity, this.criteriaField(RelatedEntity, joinColumn)),
            ),
          ),
        );
        if (!childCriteria) continue;
        await this.removeDependents(RelatedEntity, childCriteria, mode);
        continue;
      }
      const key = parentKey ?? this.keyColumnsOf(entity)[0];
      const parentIds = [
        ...new Set(
          removed
            .map((row) => this.keyInColumn(entity, key, row, RelatedEntity, fkColumn))
            .filter((id) => id !== undefined && id !== null),
        ),
      ];
      if (parentIds.length === 0) continue;
      // One statement for every dependent: `fk = ?` or `fk IN (...)`.
      const childCriteria = {
        [fkColumn]: parentIds.length === 1 ? parentIds[0] : parentIds,
      } as any;
      await this.removeDependents(RelatedEntity, childCriteria, mode);
    }
  }

  /** {@link carriedKey} for a row of `entity`. */
  private carriedKey(entity: ClazzType<any>, field: string, stored: unknown): unknown {
    return carriedKey(entity, this.resolver.resolveEntityMetadata(entity)?.columns, field, stored);
  }

  /** {@link foreignKeyValues} for a row of `entity`. */
  private carriedForeignKey(
    entity: ClazzType<any>,
    keys: FkWriteKeys,
    stored: unknown,
  ): Record<string, unknown> {
    return foreignKeyValues(keys, (property) => this.carriedKey(entity, property, stored));
  }

  /**
   * The key `row`, a row of `from`, holds under `property`, in the form a
   * where clause on `to` takes for `column`. The two columns hold the same
   * value in the database, but only one of them may have a transformer.
   */
  private keyInColumn(
    from: ClazzType<any>,
    held: ColumnMetadata | string,
    row: Record<string, unknown>,
    to: ClazzType<any>,
    column: string,
  ): unknown {
    const field = typeof held === "string" ? held : (held.propertyKey ?? held.name);
    const convert = keyConversion(
      { entity: from, columns: columnsOf(from), field },
      { entity: to, columns: this.resolver.resolveEntityMetadata(to)?.columns, field: column },
    );
    return convert ? convert(row[field]) : row[field];
  }

  /**
   * `joinColumnField()` for a relation of `entity`. A relation whose join
   * column is not resolved keeps its key under its own name.
   */
  private joinColumnField(
    entity: ClazzType<any>,
    relation: string,
    rel: { joinColumn?: string; option?: { fkProperty?: string } } | undefined,
  ): string {
    if (!rel?.joinColumn) return relation;
    const columns = this.resolver.resolveEntityMetadata(entity)?.columns;
    return joinColumnField(relation, { ...rel, joinColumn: rel.joinColumn }, columns);
  }

  /**
   * The fields of a row of `entity` that a cascade writes the key of
   * `relation` to. The property of the `@Column` that declares the join column
   * takes it alone, unless that is
   *
   * - the relation property itself;
   * - in the primary key: save() finds the row by that property, so the new
   *   key goes under the other names. A key property that has one of those
   *   names is still overwritten;
   * - converted on write only: the stored key would be converted again;
   * - in the table of a JOINED child while the root's holds the relation's.
   */
  private writeKeysOf(
    entity: ClazzType<any>,
    relation: string,
    rel: { joinColumn?: string; option?: { fkProperty?: string } } | undefined,
  ): CascadeWriteKeys {
    const columns = columnsOf(entity);
    const inheritance = new InheritanceResolver();
    const root = isJoinedChild(inheritance, entity) ? inheritance.getRoot(entity) : null;
    const property = rel?.joinColumn && declaredKeyProperty(relation, rel.joinColumn, columns);
    const column = columns.find((col) => col.name === rel?.joinColumn);
    const declared =
      !!property &&
      property !== relation &&
      !!column &&
      !column.options?.primary &&
      !convertsOnWriteOnly(column) &&
      !(root && redeclaresRootJoinColumn(this.resolver, entity, root, column.name));
    return {
      declared,
      fkColumn: declared ? property : this.joinColumnField(entity, relation, rel),
      shadowKey: this.resolver.relationKeyProperty(entity, relation, rel),
      fkPropertyKey: rel?.option?.fkProperty,
    };
  }

  /** `joinColumnField()` for one column of a key over several, which only its `@Column` can name otherwise. */
  private criteriaField(entity: ClazzType<any>, joinColumn: string): string {
    const taken = isOtherProperty(this.resolver.resolveEntityMetadata(entity)?.columns, joinColumn);
    return taken ? this.resolver.joinColumnProperty(entity, joinColumn) : joinColumn;
  }

  /** Issues the removal operation on the dependent rows `criteria` names. */
  private async removeDependents(
    RelatedEntity: ClazzType<any>,
    criteria: WhereClause<any>,
    mode: "delete" | "softDelete" | "restore",
  ): Promise<void> {
    if (mode === "delete") {
      await this.ctx.delete(RelatedEntity, criteria);
    } else if (mode === "softDelete") {
      await this.ctx.softDelete(RelatedEntity, criteria);
    } else {
      await this.ctx.restore(RelatedEntity, criteria);
    }
  }

  /**
   * The criteria that match rows by a key over several columns: one branch
   * per distinct key, `columns[i] = key[i]` in each, joined by OR. Keys with
   * a null part match no row and are left out. Undefined when no key is left.
   */
  private static compositeCriteria(
    columns: readonly string[],
    keys: readonly (readonly unknown[])[],
  ): WhereClause<any> | undefined {
    const seen = new Set<string>();
    const branches: Record<string, unknown>[] = [];
    for (const key of keys) {
      const id = compositeKeyOf(key);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      branches.push(Object.fromEntries(columns.map((column, i) => [column, key[i]])));
    }
    if (branches.length === 0) return undefined;
    return (branches.length === 1 ? branches[0] : { OR: branches }) as WhereClause<any>;
  }

  /**
   * The relations whose rows hold the parent's key and cascade its removal:
   * every OneToMany and every inverse-side OneToOne with a "delete" cascade.
   */
  private cascadingDependents(entity: ClazzType<any>): DependentRelation[] {
    const dependents: DependentRelation[] = [];
    for (const rel of this.resolver.resolveOneToManyMetadata(entity)) {
      if (!hasCascade(rel.cascade, "delete")) continue;
      const RelatedEntity = rel.getRelatedEntity();
      const matchingRelation = this.resolver
        .resolveManyToOneMetadata(RelatedEntity)
        .find((m) => m.columnName === rel.mappedBy);
      if (matchingRelation && isCompositeJoin(matchingRelation)) {
        const pairs = this.resolver.resolveJoinColumnPairs(matchingRelation, entity);
        if (pairs) dependents.push({ RelatedEntity, fkColumn: pairs[0].joinColumn, pairs });
        continue;
      }
      dependents.push({
        RelatedEntity,
        fkColumn: this.joinColumnField(RelatedEntity, rel.mappedBy, matchingRelation),
        parentKey: this.resolver.resolveReferencedColumn(matchingRelation?.references, entity),
      });
    }
    for (const rel of this.resolver.resolveOneToOneMetadata(entity)) {
      if (rel.joinColumn || !rel.inverseSide) continue;
      if (!hasCascade(rel.option?.cascade, "delete")) continue;
      const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
      const owner = this.owningOneToOneFor(RelatedEntity, rel.inverseSide);
      if (!owner?.joinColumn) continue;
      if (isCompositeJoin(owner)) {
        const pairs = this.resolver.resolveJoinColumnPairs(owner, entity);
        if (pairs) dependents.push({ RelatedEntity, fkColumn: pairs[0].joinColumn, pairs });
        continue;
      }
      dependents.push({ RelatedEntity, fkColumn: this.joinColumnField(RelatedEntity, owner.propertyKey, owner) });
    }
    return dependents;
  }

  /**
   * Whether the parent read of a removal includes soft-deleted rows: a hard
   * `delete` removes a trashed parent too, so its dependents must go with
   * it (a default read skipped them and left them orphaned); `restore` acts
   * on trashed parents only; `softDelete` acts on live ones.
   */
  private static readsTrashedParents(mode: "delete" | "softDelete" | "restore"): boolean {
    return mode !== "softDelete";
  }

  /**
   * The parents a removal acts on, by property: their first primary key
   * column and each column a dependent's join column references
   * (`keyColumns`). `softDelete` acts on live parents — the parent statement
   * that follows only touches those; `delete` reads `withDeleted` because the
   * hard delete removes trashed rows as well; `restore` reads `withDeleted`
   * and keeps the soft-deleted parents, since a default read would return
   * none of the rows being restored.
   */
  private async removedParentKeys<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    mode: "delete" | "softDelete" | "restore",
    keyColumns: readonly ColumnMetadata[] = [],
    ownTable = false,
  ): Promise<Array<Record<string, unknown>>> {
    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    const pk = parentMetadata?.columns.find((col: any) => col.options?.primary);
    if (!pk) return [];

    const pkProperty = pk.propertyKey ?? pk.name;
    const parentDeletedAt =
      mode === "restore" ? this.resolver.getDeletedAtColumn(entity) : null;

    // SELECT only the PK (and, for restore, the soft-delete stamp) to
    // conserve memory.
    const parentArray = await this.removedRows(entity, ownTable, {
      where: criteria,
      select: {
        [pk.name]: true,
        ...Object.fromEntries(keyColumns.map((col) => [col.name, true])),
        ...(parentDeletedAt ? { [parentDeletedAt]: true } : {}),
      },
      ...(CascadeHandler.readsTrashedParents(mode) ? { withDeleted: true } : {}),
    });
    return parentArray
      .filter(
        (p: any) =>
          !parentDeletedAt ||
          (p[parentDeletedAt] !== undefined && p[parentDeletedAt] !== null),
      )
      .filter((p: any) => p[pkProperty] !== undefined && p[pkProperty] !== null)
      .map((p: any) => {
        const keys: Record<string, unknown> = {};
        for (const col of [pk, ...keyColumns]) {
          const property = col.propertyKey ?? col.name;
          keys[property] = p[property];
        }
        return keys;
      });
  }

  /**
   * The rows a removal on `entity` acts on. One that writes the table of the
   * class alone (`ownTable`) leaves out the subclass rows, which a read of a
   * TABLE_PER_CLASS root finds by the same criteria.
   */
  private async removedRows(
    entity: ClazzType<any>,
    ownTable: boolean,
    option: object,
  ): Promise<any[]> {
    const found = await this.ctx.find(entity, option as any);
    const rows = Array.isArray(found) ? found : found ? [found] : [];
    return ownTable ? rows.filter((row) => rowClassOf(entity, row) === entity) : rows;
  }

  /**
   * The targets of the cascading owning-side OneToOne relations of the rows
   * a removal acts on, by relation: the criteria naming the keys those rows
   * hold in each relation's join columns. A soft-delete cascade only reaches
   * a soft-deletable target.
   */
  private async collectOwnedTargets<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    mode: "delete" | "softDelete" | "restore",
    ownTable = false,
  ): Promise<Array<{ RelatedEntity: ClazzType<any>; criteria: WhereClause<any> }>> {
    const owning = this.resolver.resolveOneToOneMetadata(entity).filter((rel) => {
      if (!rel.joinColumn || !hasCascade(rel.option?.cascade, "delete")) return false;
      return mode === "delete" || !!this.resolver.getDeletedAtColumn(rel.getRelatedEntity() as ClazzType<any>);
    });
    if (owning.length === 0) return [];

    const parentDeletedAt =
      mode === "restore" ? this.resolver.getDeletedAtColumn(entity) : null;
    // Only the columns read below — the key, each join column and, for
    // restore, the soft-delete stamp — like removedParentKeys; reading whole
    // rows hydrated every column and fired afterLoad for a key lookup.
    const pk = this.resolver
      .resolveEntityMetadata(entity)
      ?.columns.find((col: any) => col.options?.primary);
    const select: Record<string, true> = {};
    if (pk) select[pk.name] = true;
    for (const rel of owning) {
      if (isCompositeJoin(rel)) {
        for (const ref of relationJoinColumns(rel)) select[this.criteriaField(entity, ref.name)] = true;
      } else {
        select[this.joinColumnField(entity, rel.propertyKey, rel)] = true;
      }
    }
    if (parentDeletedAt) select[parentDeletedAt] = true;
    const rows = await this.removedRows(entity, ownTable, {
      where: criteria,
      select,
      ...(CascadeHandler.readsTrashedParents(mode) ? { withDeleted: true } : {}),
    });
    const rowArray = rows.filter(
      (row: any) =>
        !parentDeletedAt ||
        (row[parentDeletedAt] !== undefined && row[parentDeletedAt] !== null),
    );

    const owned: Array<{ RelatedEntity: ClazzType<any>; criteria: WhereClause<any> }> = [];
    for (const rel of owning) {
      const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
      if (isCompositeJoin(rel)) {
        const pairs = this.resolver.resolveJoinColumnPairs(rel, RelatedEntity);
        if (!pairs) continue;
        const readersOf = byRowClass(entity, (rowClass) =>
          pairs.map(({ joinColumn, referenced }) => {
            const key = rowPropertyOf(rowClass, joinColumn);
            return (row: any) => this.keyInColumn(rowClass, key, row, RelatedEntity, referenced.name);
          }),
        );
        const targetCriteria = CascadeHandler.compositeCriteria(
          pairs.map((pair) => pair.referenced.propertyKey ?? pair.referenced.name),
          rowArray.map((row: any) => readersOf(row).map((read) => read(row))),
        );
        if (targetCriteria) owned.push({ RelatedEntity, criteria: targetCriteria });
        continue;
      }
      const relatedPk = this.resolver
        .resolveEntityMetadata(RelatedEntity)
        ?.columns.find((col: any) => col.options?.primary);
      if (!relatedPk) continue;
      const readersOf = byRowClass(entity, (rowClass) =>
        relationKeyProperties(rowClass, rel.propertyKey, rel).map(
          (key) => (row: any) => this.keyInColumn(rowClass, key, row, RelatedEntity, relatedPk.name),
        ),
      );
      const ids = [
        ...new Set(
          rowArray
            .map((row: any) =>
              readersOf(row)
                .map((read) => read(row))
                .find((v) => v !== undefined && v !== null),
            )
            .filter((id: unknown) => id !== undefined && id !== null),
        ),
      ];
      if (ids.length > 0) {
        const pkProperty = relatedPk.propertyKey ?? relatedPk.name;
        owned.push({
          RelatedEntity,
          criteria: { [pkProperty]: ids.length === 1 ? ids[0] : ids } as WhereClause<any>,
        });
      }
    }
    return owned;
  }

  /**
   * Soft-deletes or restores the targets of the cascading owning-side
   * OneToOne relations right away — neither statement is held back by the
   * parent's foreign key the way a hard delete is.
   */
  private async removeOwnedTargets<T>(
    entity: ClazzType<T>,
    criteria: WhereClause<T>,
    mode: "softDelete" | "restore",
  ): Promise<void> {
    for (const { RelatedEntity, criteria: targetCriteria } of await this.collectOwnedTargets(entity, criteria, mode)) {
      if (mode === "softDelete") {
        await this.ctx.softDelete(RelatedEntity, targetCriteria);
      } else {
        await this.ctx.restore(RelatedEntity, targetCriteria);
      }
    }
  }
}
