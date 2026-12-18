import type { OneToOneMetadata } from "../decorators/OneToOne";
import { relationJoinColumns } from "../decorators/RelationColumn";

/**
 * The join columns that get a unique index because they back the owning
 * side of a `@OneToOne`, so the database keeps one owner per related row:
 * one key per relation, its one join column or, for a key over several
 * columns, all of them.
 *
 * `oneToOnes` are the entity's relations with their join columns resolved.
 * A relation with `unique: false` is left out. Join columns already unique
 * are left out too, since a second index would add nothing: `uniqueAlready`
 * lists the keys the entity already has (the primary key, each
 * `@UniqueIndex`), as DB column names, and the join columns are unique when
 * one of those keys lies within them.
 *
 * @internal Package-internal — not a public API.
 */
export function oneToOneUniqueKeys(
  oneToOnes: readonly Pick<OneToOneMetadata<unknown>, "joinColumn" | "joinColumns" | "option">[],
  uniqueAlready: readonly (readonly string[])[],
): string[][] {
  const covered: (readonly string[])[] = uniqueAlready.filter((key) => key.length > 0);
  const keys: string[][] = [];
  for (const rel of oneToOnes) {
    if (rel.option?.unique === false) continue;
    const columns = relationJoinColumns(rel).map((ref) => ref.name);
    if (columns.length === 0) continue;
    if (covered.some((key) => key.every((column) => columns.includes(column)))) continue;
    covered.push(columns);
    keys.push(columns);
  }
  return keys;
}
