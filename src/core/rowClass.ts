/* eslint-disable @typescript-eslint/no-explicit-any */
import { ENTITY_TOKEN, EntityMetadata } from "../decorators/Entity";
import { ClazzType } from "../utils";
import { cachedClassMetadata } from "./cachedClassMetadata";

/** Rows given for one entity, next to each other in the input, that are written as `rowClass`. */
export interface RowRun<T, R> {
  rowClass: ClazzType<T>;
  rows: R[];
}

/**
 * The class a row given for `entity` is written as: its own class when that
 * is a subclass of `entity` in the same `@Inheritance` hierarchy, otherwise
 * `entity`. Written as `entity`, a subclass row would lose the columns and
 * the discriminator value of its class.
 *
 * A class that is no entity itself is written as the nearest entity it
 * extends. Without `@Inheritance` the two classes are separate tables, and
 * the caller named the one to write.
 */
export function rowClassOf<T>(entity: ClazzType<T>, row: unknown): ClazzType<T> {
  if (row === null || typeof row !== "object") return entity;
  const own = (row as { constructor?: unknown }).constructor;
  if (own === entity || own === Object || typeof own !== "function") return entity;
  if (!(own.prototype instanceof entity)) return entity;
  const root = hierarchyRootOf(entity);
  if (!root) return entity;
  for (let cls: any = own; cls !== entity; cls = Object.getPrototypeOf(cls)) {
    if (Reflect.hasOwnMetadata(ENTITY_TOKEN, cls)) {
      return hierarchyRootOf(cls) === root ? cls : entity;
    }
  }
  return entity;
}

/** Splits `rows` where their {@link rowClassOf} changes, so the rows keep their order. */
export function rowRunsOf<T, R>(entity: ClazzType<T>, rows: readonly R[]): RowRun<T, R>[] {
  const runs: RowRun<T, R>[] = [];
  for (const row of rows) {
    const rowClass = rowClassOf(entity, row);
    const last = runs[runs.length - 1];
    if (last?.rowClass === rowClass) last.rows.push(row);
    else runs.push({ rowClass, rows: [row] });
  }
  return runs;
}

function hierarchyRootOf(entity: ClazzType<any>): ClazzType<any> | undefined {
  const meta = cachedClassMetadata<EntityMetadata>(ENTITY_TOKEN, entity);
  return meta?.inheritanceStrategy ? (meta.inheritanceRoot ?? entity) : undefined;
}
