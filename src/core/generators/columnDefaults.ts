import {
  ColumnDefaultValue,
  isExpressionDefault,
} from "../../dialects/columnDefault";
import { sqlStringLiteral } from "../../utils/escapeSqlLiteral";
import type { DefaultValue } from "../../introspection/SchemaIR";
import { parsePostgresDefault } from "../../introspection/catalog/postgres";
import { mysqlTypes, parseMySqlDefault } from "../../introspection/catalog/mysql";
import { parseSqliteDefault } from "../../introspection/catalog/sqlite";

/**
 * A column default as the catalog reports it, read with the parsers
 * `stingerloom introspect` uses.
 *
 * - `value`: the default, or undefined when the column has none.
 * - `raw`: the catalog's own text, which a declared expression is also
 *   compared with, since PostgreSQL reports `('{}'::jsonb)` as a literal.
 * - `sql`: SQL that restores the default after `SET DEFAULT`, or undefined
 *   when there is none to restore (no default, or DEFAULT NULL).
 */
export interface CatalogDefault {
  value?: DefaultValue;
  raw?: string;
  sql?: string;
}

/**
 * Reads a PostgreSQL `information_schema.columns.column_default`. The text
 * is SQL already (`'a'::character varying`), so it restores itself.
 */
export function readPostgresDefault(raw: string | null | undefined): CatalogDefault {
  const value = parsePostgresDefault(raw);
  if (!value || value.kind === "null") return { value };
  return { value, raw: raw!, sql: raw!.trim() };
}

/**
 * Reads a MySQL or MariaDB `information_schema.COLUMNS.COLUMN_DEFAULT`.
 *
 * MySQL writes a literal unquoted and marks an expression with
 * `DEFAULT_GENERATED` in `EXTRA`; MariaDB writes SQL (`'a'`, `NULL`,
 * `current_timestamp()`). See {@link parseMySqlDefault}.
 *
 * @param columnType `COLUMN_TYPE`, which tells a number from text and a
 *   boolean (`tinyint(1)`) from a number.
 */
export function readMySqlDefault(
  raw: string | null | undefined,
  extra: string | null | undefined,
  columnType: string | null | undefined,
  mariaDb: boolean,
): CatalogDefault {
  const value = parseMySqlDefault(
    raw,
    mysqlTypes.parseType(columnType ?? "text"),
    extra ?? "",
    mariaDb ? "mariadb" : "mysql",
  );
  if (!value || value.kind === "null") return { value };
  return { value, raw: raw!, sql: mySqlDefaultSql(value) };
}

/**
 * Reads a SQLite `PRAGMA table_xinfo` `dflt_value`, the default's SQL as
 * the CREATE TABLE statement wrote it.
 */
export function readSqliteDefault(raw: string | null | undefined): CatalogDefault {
  const value = parseSqliteDefault(raw);
  if (!value || value.kind === "null") return { value };
  return { value, raw: raw!, sql: raw!.trim() };
}

function mySqlDefaultSql(value: DefaultValue): string | undefined {
  switch (value.kind) {
    case "string":
      return sqlStringLiteral(value.value, "mysql");
    case "number":
      return value.value;
    case "boolean":
      return value.value ? "1" : "0";
    case "expression":
      return `(${value.sql})`;
    default:
      return undefined;
  }
}

/**
 * Whether the catalog's default is the one a column declares, the way the
 * server stores it.
 *
 * - No default and a NULL default are the same.
 * - A number matches the same number in any spelling (`1.5`, `1.50`).
 * - A boolean matches `true` / `false` or `1` / `0`.
 * - A string matches the same text; also the same number, the same JSON
 *   value (PostgreSQL rewrites `{"a":1}` as `{"a": 1}`) or the same date
 *   with a zero time added.
 * - An expression matches when the texts agree, ignoring case, spaces,
 *   outer parentheses, and the spellings `now()`, `CURRENT_TIMESTAMP` and
 *   `current_timestamp()` of the same function.
 * - A sequence's default (`nextval(…)`) is the database's own; any
 *   declaration matches it.
 */
export function defaultMatches(
  declared: Exclude<ColumnDefaultValue, undefined>,
  current: CatalogDefault,
): boolean {
  const value = current.value;
  if (value?.kind === "sequence") return true;
  if (declared === null) return !value || value.kind === "null";
  if (!value || value.kind === "null") return false;
  if (typeof declared === "string" && isExpressionDefault(declared)) {
    const wanted = normalizeExpression(declared);
    return (
      (value.kind === "expression" && wanted === normalizeExpression(value.sql)) ||
      wanted === normalizeExpression(current.raw ?? "")
    );
  }
  if (value.kind === "expression") return false;
  const text = value.kind === "boolean" ? String(value.value) : value.value;
  if (typeof declared === "boolean") return booleanOf(text) === declared;
  if (typeof declared === "number") {
    return isNumber(text) && Number(text) === declared;
  }
  if (text === declared) return true;
  if (isNumber(text) && isNumber(declared)) return Number(text) === Number(declared);
  const json = jsonOf(text);
  if (json !== undefined && json === jsonOf(declared)) return true;
  const date = dateTimeOf(text);
  return date !== undefined && date === dateTimeOf(declared);
}

const NUMBER = /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

function isNumber(text: string): boolean {
  return NUMBER.test(text.trim());
}

function booleanOf(text: string): boolean | undefined {
  const lower = text.toLowerCase();
  if (["true", "t", "1"].includes(lower)) return true;
  if (["false", "f", "0"].includes(lower)) return false;
  return undefined;
}

/** A JSON object or array with its keys sorted, or undefined. */
function jsonOf(text: string): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.stringify(JSON.parse(text), (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          )
        : value,
    );
  } catch {
    return undefined;
  }
}

/** A date or date-time with a zero time and zero fractions taken off. */
function dateTimeOf(text: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2})(?:\.0*)?)?$/.exec(text);
  if (!match) return undefined;
  return match[2] && match[2] !== "00:00:00" ? `${match[1]} ${match[2]}` : match[1];
}

function normalizeExpression(text: string): string {
  let out = text.toLowerCase().replace(/\s+/g, "");
  while (out.startsWith("(") && out.endsWith(")") && wrapsWhole(out)) {
    out = out.slice(1, -1);
  }
  return out
    .replace(/\b(current_timestamp|current_date|current_time|localtimestamp|localtime)\(\)/g, "$1")
    .replace(/\bnow\(\)/g, "current_timestamp")
    .replace(/\bcurdate\(\)/g, "current_date")
    .replace(/\bcurtime\(\)/g, "current_time");
}

/** Whether the first parenthesis of `text` closes at its last character. */
function wrapsWhole(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    if (depth === 0 && i < text.length - 1) return false;
  }
  return true;
}
