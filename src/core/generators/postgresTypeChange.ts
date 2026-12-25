import { renderDefaultValue } from "../../dialects/columnDefault";
import type { ColumnChange } from "./SchemaDiff";

const TEXT_TYPES = /^(CHARACTER VARYING|VARCHAR|CHARACTER|CHAR|BPCHAR|TEXT|LONGTEXT)$/;
const INTEGER_TYPES = /^(INTEGER|INT|INT4)$/;
const BOOLEAN_TYPES = /^(BOOLEAN|BOOL)$/;
const BINARY_TYPES = /^(BYTEA|BLOB)$/;

/** `VARCHAR(20)` → `VARCHAR`: the types above are compared without arguments. */
function bareType(type: string | undefined): string {
  return (type ?? "").replace(/\(.*\)/, "").trim().toUpperCase();
}

/**
 * The cast PostgreSQL needs in a `USING` expression to change a column from
 * one type to the other, or `undefined` where it needs none or has none. It
 * does not apply an explicit cast by itself, because a value may not fit the
 * new type (`'abc'` as an integer).
 */
function explicitCast(from: string | undefined, to: string | undefined, type: string): string | undefined {
  const [source, target] = [bareType(from), bareType(to)];
  if (!source || !target) return undefined;
  if (TEXT_TYPES.test(source)) return TEXT_TYPES.test(target) ? undefined : `::${type}`;
  // By way of text, which takes 0 and 1 only: the direct cast makes every
  // other number TRUE.
  if (INTEGER_TYPES.test(source) && BOOLEAN_TYPES.test(target)) return `::text::${type}`;
  if (BOOLEAN_TYPES.test(source) && INTEGER_TYPES.test(target)) return `::${type}`;
  return undefined;
}

/** The {@link explicitCast} of a column's change, in the given direction. */
function castFor(
  col: ColumnChange,
  type: string,
  direction: "up" | "down",
): string | undefined {
  const declared = col.comparisonType ?? col.columnType;
  if (direction === "down") return explicitCast(declared, col.currentType, type);
  // Text cast to bytea reads backslashes as escapes. In down() the text is
  // what bytea was written as, which reads back as the same bytes.
  return BINARY_TYPES.test(bareType(declared))
    ? undefined
    : explicitCast(col.currentType, declared, type);
}

/** Whether changing the column to its declared type needs `USING`. */
export function convertsUp(col: ColumnChange): boolean {
  return col.typeChanged !== false && castFor(col, "", "up") !== undefined;
}

/** Whether a change of a column's type needs `USING` in `up` or in `down`. */
export function convertsValues(col: ColumnChange): boolean {
  return (
    col.typeChanged !== false &&
    (convertsUp(col) || castFor(col, "", "down") !== undefined)
  );
}

/**
 * The `ALTER TABLE` actions that change a PostgreSQL column's type: `up` to
 * the declared type, `down` to the one the database had.
 *
 * A default is an expression of the old type, and PostgreSQL refuses a type it
 * cannot convert that to. A change that needs `USING` in either direction
 * therefore drops the default first and sets it again for the new type. A
 * default that no entity declares comes back in `down` only.
 *
 * @param column the escaped column name
 * @param type the type to change to, as SQL
 */
export function postgresTypeActions(
  col: ColumnChange,
  column: string,
  type: string,
  direction: "up" | "down",
): string[] {
  const cast = castFor(col, type, direction);
  const change = `ALTER COLUMN ${column} TYPE ${type}${cast ? ` USING ${column}${cast}` : ""}`;
  if (!convertsValues(col)) return [change];

  const declares = col.defaultValue !== undefined;
  // PostgreSQL converts a default the entity does not declare by itself where
  // it needs no USING.
  const carried = !declares && !convertsUp(col);
  if (direction === "up" && carried) return [change];

  const declared =
    col.defaultValue === undefined || col.defaultValue === null
      ? undefined
      : renderDefaultValue(col.defaultValue, "postgres");
  // `null` is a column known to have no default, `undefined` an unknown one.
  const hadDefault = col.currentDefault !== null;
  const hasDefault =
    direction === "up" ? hadDefault : declared !== undefined || (hadDefault && carried);
  const next = direction === "up" ? declared : (col.currentDefault ?? undefined);
  return [
    ...(hasDefault ? [`ALTER COLUMN ${column} DROP DEFAULT`] : []),
    change,
    ...(next === undefined ? [] : [`ALTER COLUMN ${column} SET DEFAULT ${next}`]),
  ];
}

/**
 * The default a generated key takes its values from, for the type it changes
 * to. No entity declares it with `default`, and INSERT leaves the column out,
 * so a conversion that only dropped it would make every insert fail.
 */
export function generatedKeyDefault(
  options: { generationStrategy?: string; autoIncrement?: boolean } | undefined,
  currentDefault: string | null | undefined,
): string | undefined {
  const current = currentDefault ?? "";
  if (options?.generationStrategy === "uuid") {
    // The catalog names the schema of an extension outside the search path.
    const call = /(?:(?:"(?:[^"]|"")+"|\w+)\.)?(?:gen_random_uuid|uuid_generate_v4)\(\)/.exec(current);
    return `(${call ? call[0] : "gen_random_uuid()"})`;
  }
  const sequence = options?.autoIncrement && /nextval\('(?:[^']|'')+'::regclass\)/.exec(current);
  return sequence ? `(${sequence[0]})` : undefined;
}
