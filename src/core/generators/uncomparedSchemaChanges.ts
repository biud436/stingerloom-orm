import { ClazzType } from "../../utils";
import { MANY_TO_ONE_TOKEN, ManyToOneMetadata } from "../../decorators/ManyToOne";
import { ONE_TO_ONE_TOKEN, OneToOneMetadata } from "../../decorators/OneToOne";
import { COMPUTED_COLUMN_TOKEN } from "../../decorators/ComputedColumn";
import { collectEntityColumns } from "./entityColumns";
import type { PrimaryKeyDifference } from "./SchemaDiff";
import type { SchemaDialect } from "./SchemaGenerator";

/**
 * Where the list of change kinds the schema diff does not compare is
 * documented, for the notices below to point at.
 */
export const UNCOMPARED_CHANGES_DOC =
  "docs/migrations.md#what-the-schema-diff-does-not-compare";

/** The index changes a generated migration leaves out. */
const GENERATE_INDEX_GAPS =
  "removed or redefined expression indexes, changed index where/using/include";

/**
 * The change kinds neither `synchronize` nor `migrate:generate` compares
 * against an existing table, narrowed to the ones these entities can run
 * into: a kind is listed only when some entity declares the property whose
 * change would go unnoticed. Index changes are always listed — an index
 * removed from an entity leaves nothing behind to declare it.
 *
 * Both do create the indexes and foreign keys an entity adds, except a
 * foreign key on SQLite (see {@link sqliteForeignKeyGap}).
 *
 * @param indexes What the caller leaves out of index changes: `synchronize`
 *   drops no index, while `migrate:generate` compares an index's key columns
 *   and uniqueness (see `SchemaDiffOptions.detectIndexes`).
 * @param defaults What the caller leaves out of default changes, listed
 *   when some column declares a default: `synchronize` compares none, while
 *   `migrate:generate` writes a declared default but leaves one the entity
 *   stopped declaring (see `SchemaDiffOptions.detectDefaults`).
 * @param foreignKeys Whether the caller leaves the foreign keys a table has
 *   as they are, as `synchronize` does: changed `onDelete` / `onUpdate`,
 *   listed when some relation declares one, and the constraint a relation had
 *   before it referenced another table, listed when some relation declares a
 *   constraint.
 */
function uncomparedKinds(
  entities: ClazzType<unknown>[],
  indexes: string,
  defaults: string,
  foreignKeys: boolean,
): string[] {
  const columns = entities.flatMap((entity) => collectEntityColumns(entity));
  const relations = entities.flatMap(owningRelations);

  const kinds: string[] = [];
  if (columns.some((col) => col.options.default !== undefined)) {
    kinds.push(defaults);
  }
  if (
    foreignKeys &&
    relations.some(
      (rel) =>
        rel.option?.onDelete !== undefined || rel.option?.onUpdate !== undefined,
    )
  ) {
    kinds.push("changed foreign key onDelete/onUpdate");
  }
  if (
    foreignKeys &&
    relations.some((rel) => rel.option?.createForeignKeyConstraints !== false)
  ) {
    kinds.push("the old foreign key of a relation that references another table now");
  }
  kinds.push(indexes);
  if (
    entities.some(
      (entity) =>
        ((Reflect.getMetadata(COMPUTED_COLUMN_TOKEN, entity.prototype) ??
          []) as unknown[]).length > 0,
    )
  ) {
    kinds.push("changed computed column expressions");
  }
  return kinds;
}

/**
 * The `@ManyToOne` / owning `@OneToOne` relations an entity declares a
 * foreign key for. A `@OneToOne` without `inverseSide` is the owning one: its
 * join column may come from `@RelationColumn`, which the resolver reads later,
 * so the raw metadata need not carry it yet.
 */
function owningRelations(
  entity: ClazzType<unknown>,
): Array<ManyToOneMetadata<unknown> | OneToOneMetadata<unknown>> {
  const manyToOnes = (Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity) ??
    Reflect.getMetadata(MANY_TO_ONE_TOKEN, entity.prototype) ??
    []) as ManyToOneMetadata<unknown>[];
  const oneToOnes = (Reflect.getMetadata(ONE_TO_ONE_TOKEN, entity) ??
    []) as OneToOneMetadata<unknown>[];
  return [...manyToOnes, ...oneToOnes.filter((rel) => !rel.inverseSide)];
}

/**
 * SQLite cannot add a foreign key constraint to an existing table, so a
 * relation added to one gets its column but not its constraint. Listed when
 * some entity declares a relation.
 */
function sqliteForeignKeyGap(
  entities: ClazzType<unknown>[],
  dialect: SchemaDialect,
): string[] {
  return dialect === "sqlite" &&
    entities.some((e) => owningRelations(e).length > 0)
    ? ["foreign key constraints for relations added to an existing table"]
    : [];
}

/**
 * The one-line notice `synchronize` logs once per boot when a table already
 * existed: what it leaves as it is on such a table.
 */
export function describeSynchronizeGaps(
  entities: ClazzType<unknown>[],
  dialect: SchemaDialect,
): string {
  const kinds = [
    ...uncomparedKinds(
      entities,
      "removed or redefined indexes",
      "changed column defaults",
      true,
    ),
    ...sqliteForeignKeyGap(entities, dialect),
  ];
  return (
    `synchronize does not apply these to existing tables: ${kinds.join(", ")}. ` +
    `Write a migration for them (see ${UNCOMPARED_CHANGES_DOC}).`
  );
}

/**
 * The one-line notice `migrate:generate` logs when it diffed an existing
 * table: what a generated migration leaves out. The same kinds as
 * {@link describeSynchronizeGaps}, but for indexes, defaults and foreign
 * keys only what the diff does not compare. A SQLite table is recreated for
 * the changes it cannot make in place, so the kinds are the same on every
 * dialect.
 *
 * @param _dialect The dialect the migration is generated for.
 */
export function describeGenerateGaps(
  entities: ClazzType<unknown>[],
  _dialect: SchemaDialect,
): string {
  const kinds = uncomparedKinds(
    entities,
    GENERATE_INDEX_GAPS,
    "removed column defaults",
    false,
  );
  return (
    `migrate:generate does not write these for existing tables: ${kinds.join(", ")}. ` +
    `Add them to the migration by hand (see ${UNCOMPARED_CHANGES_DOC}).`
  );
}

/**
 * What `synchronize` and `migrate:generate` warn about a table whose primary
 * key is not the declared one, which neither changes.
 */
export function describePrimaryKeyDifference({
  tableName,
  entity,
  current,
  declared,
  notGenerated,
}: PrimaryKeyDifference): string {
  const list = (columns: string[]) => `(${columns.join(", ")})`;
  const isSame =
    current.length === declared.length && current.every((column) => declared.includes(column));
  const parts = [
    ...(isSame
      ? []
      : [
          `The primary key of "${tableName}" is on ${list(current)} in the database, and ${entity.name} declares it on ${list(declared)}.`,
        ]),
    ...(notGenerated !== undefined
      ? [
          `${entity.name} declares "${notGenerated}" of "${tableName}" generated, but the database does not generate it, so an INSERT without a value fails.`,
        ]
      : []),
  ];
  return (
    `${parts.join(" ")} Neither synchronize nor migrate:generate changes a primary key. ` +
    `Write a migration for it (see ${UNCOMPARED_CHANGES_DOC}).`
  );
}
