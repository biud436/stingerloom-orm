import { UNIQUE_INDEX_TOKEN, type UniqueIndexMetadata } from "../../decorators/UniqueIndex";
import type { OneToOneMetadata } from "../../decorators/OneToOne";
import { oneToOneUniqueColumns } from "../oneToOneUniqueColumns";
import type { ColumnMetadata } from "../../scanner/ColumnScanner";
import type { ClazzType } from "../../utils";

/**
 * The unique keys `entity` declares, as DB column names: the primary key,
 * each `@UniqueIndex`, then the join column of each owning `@OneToOne`
 * (`oneToOnes`, with join columns resolved). `propertyToColumn` maps the
 * property keys a `@UniqueIndex` may name to their columns.
 *
 * @internal Package-internal — not a public API.
 */
export function declaredUniqueKeys(
  entity: ClazzType<unknown>,
  columns: readonly ColumnMetadata[],
  propertyToColumn: ReadonlyMap<string, string>,
  oneToOnes: readonly Pick<OneToOneMetadata<unknown>, "joinColumn" | "option">[] = [],
): string[][] {
  const keys: string[][] = [];
  const primaryKey = columns
    .filter((col) => col.options?.primary)
    .map((col) => col.name);
  if (primaryKey.length > 0) keys.push(primaryKey);
  const uniqueIndexes =
    (Reflect.getMetadata(UNIQUE_INDEX_TOKEN, entity) as UniqueIndexMetadata[] | undefined) ?? [];
  for (const index of uniqueIndexes) {
    keys.push(index.columns.map((name) => propertyToColumn.get(name) ?? name));
  }
  for (const column of oneToOneUniqueColumns(oneToOnes, keys)) {
    keys.push([column]);
  }
  return keys;
}

/**
 * A unique key an INSERT can collide on without its conflict target
 * colliding too: every column of the key is written, and the key does not
 * contain the whole target. A key that does contain the target only
 * collides on a row the target collides on as well. Undefined when there is
 * none.
 *
 * @internal Package-internal — not a public API.
 */
export function uniqueKeyOutsideTarget(
  keys: readonly string[][],
  target: readonly string[],
  written: ReadonlySet<string>,
): string[] | undefined {
  return keys.find(
    (key) =>
      key.every((column) => written.has(column)) &&
      !target.every((column) => key.includes(column)),
  );
}
