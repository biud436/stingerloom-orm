/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import { ColumnMetadata, MetadataLayerRegistry } from "../../scanner";
import { DefaultNamingStrategy, NamingStrategy } from "../generators/NamingStrategy";
import { ENTITY_TOKEN, EntityMetadata } from "../../decorators/Entity";
import { COLUMN_TOKEN } from "../../decorators/Column";
import { CREATE_TIMESTAMP_TOKEN } from "../../decorators/CreateTimestamp";
import { UPDATE_TIMESTAMP_TOKEN } from "../../decorators/UpdateTimestamp";
import { DELETED_AT_TOKEN } from "../../decorators/DeletedAt";
import { VERSION_TOKEN } from "../../decorators/Version";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Tokens that store a column reference: the property key until a naming pass
 * runs, the DB column name after it.
 */
const COLUMN_NAME_TOKENS = [
  CREATE_TIMESTAMP_TOKEN,
  UPDATE_TIMESTAMP_TOKEN,
  DELETED_AT_TOKEN,
  VERSION_TOKEN,
] as const;

/**
 * The names a strategy resolves for one entity class. Explicit names are
 * left out because no strategy changes them.
 */
interface ResolvedNames {
  /** `null` when the table name is explicit or comes from an STI root. */
  table: string | null;
  /** Property key -> column name. */
  columns: Map<string, string>;
}

/**
 * The names live EntityManagers resolved for one entity class, and the
 * managers that query with them.
 */
interface NamingHold {
  names: ResolvedNames;
  holders: Set<object>;
}

/**
 * Names are written onto the class metadata itself, which every manager
 * reads. A hold records who depends on the names currently written there,
 * so a manager with another strategy cannot rename them underneath.
 */
const namingHolds = new WeakMap<Function, NamingHold>();
const heldEntities = new WeakMap<object, Set<Function>>();

function resolvedNames(
  entity: ClazzType<any>,
  strategy: NamingStrategy,
): ResolvedNames | undefined {
  const meta = Reflect.getMetadata(ENTITY_TOKEN, entity) as EntityMetadata | undefined;
  if (!meta) return undefined;
  const table =
    !meta.nameExplicit && !meta.inheritanceRoot
      ? strategy.tableName(meta.rawClassName ?? entity.name)
      : null;
  const columns = new Map<string, string>();
  const declared: ColumnMetadata[] = Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ?? [];
  for (const col of declared) {
    if (!col.nameExplicit && col.propertyKey) {
      columns.set(String(col.propertyKey), strategy.columnName(col.propertyKey as string));
    }
  }
  return { table, columns };
}

/**
 * The names that differ between what live managers use and what another
 * strategy resolves, as "displayName is 'display_name' there and
 * 'displayName' here". Empty when nothing would be renamed. A column only
 * one side has, such as an injected tenant column, renames nothing.
 */
function namesThatDiffer(held: ResolvedNames, wanted: ResolvedNames): string[] {
  const parts: string[] = [];
  if (held.table !== wanted.table) {
    parts.push(`the table is '${held.table ?? "(explicit)"}' there and '${wanted.table ?? "(explicit)"}' here`);
  }
  for (const [property, name] of wanted.columns) {
    const other = held.columns.get(property);
    if (other !== undefined && other !== name) {
      parts.push(`${property} is '${other}' there and '${name}' here`);
    }
  }
  return parts;
}

/**
 * Throws when `strategy` would rename an entity another live EntityManager
 * is using under different names. `owner` is the manager asking; its own
 * holds never conflict. Without an owner, every live holder counts.
 *
 * @internal Package-internal — not a public API.
 */
export function assertNamingStrategyAvailable(
  entities: Iterable<ClazzType<any>>,
  strategy: NamingStrategy | undefined,
  owner?: object,
): void {
  const ns = strategy ?? new DefaultNamingStrategy();
  for (const entity of entities) {
    const hold = namingHolds.get(entity);
    if (!hold) continue;
    let heldByOther = false;
    for (const holder of hold.holders) {
      if (holder !== owner) {
        heldByOther = true;
        break;
      }
    }
    if (!heldByOther) continue;
    const names = resolvedNames(entity, ns);
    if (names === undefined) continue;
    const differ = namesThatDiffer(hold.names, names);
    if (differ.length === 0) continue;
    const shown = differ.slice(0, 3);
    if (differ.length > 3) shown.push(`${differ.length - 3} more`);
    throw new OrmError(
      OrmErrorCode.INVALID_CONFIG,
      `Entity '${entity.name}' is in use by another EntityManager under different names: ` +
        `${shown.join(", ")}. ` +
        `Table and column names are stored on the entity class, so applying this naming strategy would ` +
        `rename them for the EntityManager that is already using them.`,
      `Use the same namingStrategy for every connection that registers '${entity.name}', ` +
        `or call propagateShutdown() on the other EntityManager first.`,
    );
  }
}

/**
 * Releases every hold `owner` took, so another strategy may rename the
 * entities once no live manager uses their current names.
 *
 * @internal Package-internal — not a public API.
 */
export function releaseNamingStrategyHolds(owner: object): void {
  const entities = heldEntities.get(owner);
  if (!entities) return;
  for (const entity of entities) {
    const hold = namingHolds.get(entity);
    if (!hold) continue;
    hold.holders.delete(owner);
    if (hold.holders.size === 0) namingHolds.delete(entity);
  }
  heldEntities.delete(owner);
}

function holdNames(
  owner: object,
  entities: ClazzType<any>[],
  strategy: NamingStrategy,
): void {
  releaseNamingStrategyHolds(owner);
  const held = new Set<Function>();
  for (const entity of entities) {
    const names = resolvedNames(entity, strategy);
    if (names === undefined) continue;
    const hold = namingHolds.get(entity);
    if (hold && hold.holders.size > 0 && namesThatDiffer(hold.names, names).length === 0) {
      // Same names: share the hold, and remember columns only this
      // manager resolved.
      for (const [property, name] of names.columns) {
        if (!hold.names.columns.has(property)) hold.names.columns.set(property, name);
      }
      hold.holders.add(owner);
    } else {
      // No other live holder can use different names here: the assertion
      // before applying rejected them.
      namingHolds.set(entity, { names, holders: new Set([owner]) });
    }
    held.add(entity);
  }
  heldEntities.set(owner, held);
}

/**
 * Resolve table and column names on the supplied entities through
 * `strategy`, mutating their decorator metadata in place.
 *
 * Backs `EntityManager.applyNamingStrategyToEntities()` (the public static
 * the migration CLI calls so `migrate:generate` does not diff camelCase
 * property names against snake_case DB columns) and the per-connection
 * application in `register()` / `attach()`, which pass themselves as
 * `owner` so the names stay fixed while they use them.
 *
 * Idempotent: re-running with the same strategy is a no-op because the
 * `nameExplicit` flag is preserved and column names are already
 * snake-cased on the second pass.
 *
 * @internal Package-internal — not a public API.
 */
export function applyNamingStrategyToEntities(
  entities: Iterable<ClazzType<any>>,
  strategy?: NamingStrategy,
  owner?: object,
): void {
  const ns = strategy ?? new DefaultNamingStrategy();
  const list = [...entities];
  assertNamingStrategyAvailable(list, ns, owner);

  for (const entity of list) {
    const meta = Reflect.getMetadata(ENTITY_TOKEN, entity) as EntityMetadata | undefined;
    if (!meta) continue;

    // 1. Table name (skip STI children — they share the root's table name)
    if (!meta.nameExplicit && !meta.inheritanceRoot) {
      meta.name = ns.tableName(meta.rawClassName ?? entity.name);
    }

    const columns: ColumnMetadata[] = Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ?? [];

    // Timestamp / DeletedAt / Version tokens are used as SQL column names.
    // They hold the property key before the first pass and the resolved
    // name after it, so find their column before the names change.
    const tokenColumns: [symbol, ColumnMetadata][] = [];
    for (const token of COLUMN_NAME_TOKENS) {
      const current = Reflect.getMetadata(token, entity) as string | undefined;
      if (!current) continue;
      const col =
        columns.find((c) => c.propertyKey === current) ??
        columns.find((c) => c.name === current);
      if (col) tokenColumns.push([token, col]);
    }

    // 2. Column names. Columns without a propertyKey are DDL-only entries a
    //    previous registerEntities() injected in place (the STI/TPT
    //    discriminator) — renaming them through the strategy would replace
    //    their explicit DB name with columnName(undefined) and break the
    //    next connection's CREATE TABLE.
    for (const col of columns) {
      if (!col.nameExplicit && col.propertyKey) {
        col.name = ns.columnName(col.propertyKey);
      }
    }
    // Also update entity metadata's columns reference
    if (meta.columns) {
      for (const col of meta.columns as unknown as ColumnMetadata[]) {
        if (!col.nameExplicit && col.propertyKey) {
          col.name = ns.columnName(col.propertyKey);
        }
      }
    }

    // 3. Point the tokens at their column's resolved name.
    for (const [token, col] of tokenColumns) {
      if (col.name && Reflect.getMetadata(token, entity) !== col.name) {
        Reflect.defineMetadata(token, col.name, entity);
      }
    }

    // 4. Update Reflect metadata
    Reflect.defineMetadata(ENTITY_TOKEN, meta, entity);
    Reflect.defineMetadata(COLUMN_TOKEN, columns, entity.prototype);
  }
  if (owner) holdNames(owner, list, ns);
  // The renames above edit metadata objects in place, outside the layers.
  MetadataLayerRegistry.getInstance().noteMetadataChanged();
}
