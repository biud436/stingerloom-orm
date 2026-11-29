import type { OneToOneMetadata } from "../decorators/OneToOne";

/**
 * The join columns that get a unique index because they back the owning
 * side of a `@OneToOne`, so the database keeps one owner per related row.
 *
 * `oneToOnes` are the entity's relations with their join columns resolved.
 * A relation with `unique: false` is left out. A column already unique on
 * its own is left out too, since a second index would add nothing:
 * `uniqueAlready` lists the keys the entity already has (the primary key,
 * each `@UniqueIndex`), as DB column names.
 *
 * @internal Package-internal — not a public API.
 */
export function oneToOneUniqueColumns(
  oneToOnes: readonly Pick<OneToOneMetadata<unknown>, "joinColumn" | "option">[],
  uniqueAlready: readonly (readonly string[])[],
): string[] {
  const covered = new Set(
    uniqueAlready.filter((key) => key.length === 1).map((key) => key[0]),
  );
  const columns: string[] = [];
  for (const rel of oneToOnes) {
    if (!rel.joinColumn || rel.option?.unique === false) continue;
    if (covered.has(rel.joinColumn)) continue;
    covered.add(rel.joinColumn);
    columns.push(rel.joinColumn);
  }
  return columns;
}
