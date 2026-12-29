/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ClazzType } from "../../utils";
import type { InheritanceResolver } from "../InheritanceResolver";
import type { RelationMetadataResolver } from "../RelationMetadataResolver";
import { collectTableComputedColumns, declaredComputedColumns } from "../generators/entityColumns";
import { joinColumnSource } from "../generators/RelatedPkTypeResolver";

/** The SELECT expression a page reads a key column through. */
export interface KeyExpression {
  /** The expression over the column's SQL name. */
  select: (column: string) => string;
  /** The value is a number, also where the driver returns it as a string. */
  numeric: boolean;
}

/** The value the driver returns for the column itself. */
export const KEY_AS_IS: KeyExpression = { select: (column) => column, numeric: false };

/** The text PostgreSQL writes for the value, which it reads back as the same value. */
export const KEY_AS_TEXT: KeyExpression = {
  select: (column) => `CAST(${column} AS text)`,
  numeric: false,
};

/** The same on MySQL and MariaDB: a date with every digit of its fraction. */
const KEY_AS_CHAR: KeyExpression = { select: (column) => `CAST(${column} AS CHAR)`, numeric: false };

/** The number MySQL orders an ENUM by, or a FLOAT without the rounding of its text. */
const KEY_AS_NUMBER: KeyExpression = { select: (column) => `(${column} + 0)`, numeric: true };

/** Column types whose value `pg` returns as PostgreSQL holds it. */
const POSTGRES_EXACT_TYPES: ReadonlySet<string> = new Set([
  "int", "number", "bigint", "decimal", "boolean", "varchar", "char", "text", "longtext", "uuid", "enum",
]);

/**
 * How a keyset page reads a key column whose value, as the driver returns
 * it, would not find its row again. Undefined when it would.
 *
 * - A date becomes a `Date`: whole milliseconds, and in a cursor string a
 *   UTC time that a column without a time zone compares as local time.
 * - MySQL orders an ENUM by the position of its values and compares it with
 *   a string alphabetically, and rounds a FLOAT when it writes it as text.
 * - `NaN` and `Infinity` of a PostgreSQL float have no JSON form.
 *
 * SQLite returns values as it stores them.
 *
 * @param types The declared type in each table the column is read from (see
 *   {@link keyColumnTypes}); empty when it is not known.
 */
export function keyExpressionFor(
  dialect: string | undefined,
  types: readonly string[],
): KeyExpression | undefined {
  if (dialect === "postgres") {
    const exact = types.length > 0 && types.every((type) => POSTGRES_EXACT_TYPES.has(type));
    return exact ? undefined : KEY_AS_TEXT;
  }
  if (dialect !== "mysql" || types.length === 0) return undefined;
  if (types.every((type) => /^(date|time)/i.test(type))) return KEY_AS_CHAR;
  if (types.every((type) => /^float/i.test(type))) return KEY_AS_NUMBER;
  // MySQL makes a VARCHAR of an ENUM that comes from two tables, and orders
  // and compares that one alphabetically.
  return types.length === 1 && /^enum/i.test(types[0]) ? KEY_AS_NUMBER : undefined;
}

/**
 * The declared type of `column`, a database column of `entity`'s rows, in
 * each table a read of `entity` takes it from: several for a column that
 * more than one table of a hierarchy holds, none when nothing declares it.
 */
export function keyColumnTypes(
  ctx: { inheritanceResolver: InheritanceResolver; resolver: RelationMetadataResolver },
  entity: ClazzType<any>,
  column: string,
): string[] {
  const { inheritanceResolver, resolver } = ctx;
  const strategy = inheritanceResolver.getStrategy(entity);
  // The rows of these hold the column once, in the table of the class itself.
  const own = declaredType(resolver, entity, column);
  if (own !== undefined && strategy !== "TABLE_PER_CLASS") return [own];
  const types = inheritanceResolver
    .getConcreteEntities(entity)
    .map((holder) => declaredType(resolver, holder, column))
    .filter((type): type is string => type !== undefined);
  return strategy === "SINGLE_TABLE" ? types.slice(0, 1) : types;
}

/** The type `entity` declares for `column`: a column, a generated column or a join column. */
function declaredType(
  resolver: RelationMetadataResolver,
  entity: ClazzType<any>,
  column: string,
): string | undefined {
  const declared = resolver.resolveEntityMetadata(entity)?.columns.find((col) => col.name === column);
  if (declared) return declared.options?.type;

  const computed = [...declaredComputedColumns(entity), ...collectTableComputedColumns(entity)].find(
    (col) => col.name === column,
  );
  if (computed) return computed.options.type ?? "text";

  for (const relation of resolver.resolveForeignKeyRelations(entity)) {
    const ref = relation.joinColumns.find((join) => join.name === column);
    if (!ref) continue;
    const related = resolver.resolveEntityMetadata(relation.getRelatedEntity() as ClazzType<any>);
    const held = joinColumnSource(related?.columns ?? [], ref.referencedColumn ?? relation.references);
    return held?.options?.type;
  }
  return undefined;
}
