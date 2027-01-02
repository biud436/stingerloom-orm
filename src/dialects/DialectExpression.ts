import type { Sql } from "../utils/sqlTag";
import type { DialectName } from "../core/ColumnTypeRegistry";
import { PostgresExpression } from "./expression/PostgresExpression";
import { MySqlExpression } from "./expression/MySqlExpression";
import { SqliteExpression } from "./expression/SqliteExpression";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";

/**
 * Metadata about a JSON/JSONB column, threaded through JSON-path expression
 * resolution so dialect implementations can branch on storage type.
 *
 * Needed because PostgreSQL distinguishes `json` (text-backed, no native
 * containment operator) from `jsonb` (binary-encoded, supports `@>`, `?`,
 * `jsonb_path_ops` GIN). MySQL/SQLite expose only a single JSON type each
 * and generally ignore this hint.
 */
export interface ColumnJsonMeta {
  /** Underlying storage type as declared by `@Column({ type })`. */
  dbType: "json" | "jsonb";
  /** Whether the column itself is nullable. */
  nullable: boolean;
}

/**
 * Strategy interface for dialect-specific SQL expression generation.
 *
 * Each method takes already-qualified column identifiers (e.g. `"u"."name"`)
 * and user-supplied values, returning a parameterized `Sql` object.
 *
 * Implementations live in `src/dialects/expression/`.
 */
export interface DialectExpression {
  /** The dialect this expression generator targets. */
  readonly dialect: DialectName;

  /**
   * Case-insensitive LIKE.
   *
   * - PostgreSQL: native `ILIKE`
   * - MySQL: `LIKE` (case-insensitive by default with utf8mb4_general_ci)
   * - SQLite: `LIKE` (case-insensitive for ASCII)
   */
  ilike(column: string, value: string): Sql;

  /**
   * Case-insensitive LIKE with an explicit ESCAPE clause and collation-
   * independent semantics.
   *
   * Unlike {@link ilike}, this method guarantees case-insensitive behavior
   * on every dialect regardless of the column's collation:
   *
   * - PostgreSQL: `col ILIKE pattern ESCAPE '\'`
   * - MySQL:      `LOWER(col) LIKE LOWER(pattern) ESCAPE '\'`
   * - SQLite:     `LOWER(col) LIKE LOWER(pattern) ESCAPE '\'`
   *
   * Caller is responsible for escaping `%` / `_` / `\` in the user portion
   * of the pattern (see `escapeLikeValue` in core/expressions).
   *
   * @param column - Already-escaped column identifier (e.g. `"u"."name"`).
   * @param pattern - LIKE pattern. Metacharacters in user input should be
   *                  pre-escaped; the wildcards added by callers (e.g.
   *                  leading/trailing `%` for `contains`) are left intact.
   */
  caseInsensitiveLike(column: string, pattern: string): Sql;

  /**
   * Full-text search condition.
   *
   * - PostgreSQL: `to_tsvector('lang', col) @@ plainto_tsquery('lang', query)`.
   *   Multi-column form composes `COALESCE(c1, '') || ' ' || COALESCE(c2, '')`
   *   inside the tsvector so a single GIN expression index can serve the predicate.
   * - MySQL: `MATCH(c1, c2) AGAINST(query IN <mode> MODE)` — `boolean` (default)
   *   or `natural` (natural language).
   * - SQLite: throws (use FTS5 virtual tables with raw queries).
   *
   * @param columns - One already-escaped column identifier or an array of them.
   * @param query - The search query string (parameterized).
   * @param optionsOrLanguage - Either an options object or, for back-compat, a
   *                            PostgreSQL text search config string.
   */
  fullTextSearch(
    columns: string | readonly string[],
    query: string,
    optionsOrLanguage?: string | FullTextSearchOptions,
  ): Sql;

  /**
   * Extract a value at a JSON path inside a `json`/`jsonb` column.
   *
   * @param column - Already-escaped column identifier (e.g. `"u"."metadata"`).
   * @param path - Path segments (strings navigate objects, numbers navigate arrays).
   * @param asText - When true, coerce the extracted value to text (`->>` / `JSON_UNQUOTE`);
   *                when false, return raw JSON (`->` / `JSON_EXTRACT`).
   * @param meta - Optional column metadata. Used by dialects that branch on `json` vs `jsonb`.
   */
  jsonExtract(
    column: string,
    path: ReadonlyArray<string | number>,
    asText: boolean,
    meta?: ColumnJsonMeta,
  ): Sql;

  /**
   * The text at a JSON path, with SQL NULL where the document holds a JSON
   * `null`. Implement it when `jsonExtract(…, true)` does not do that: MySQL
   * unquotes a JSON `null` to the string `'null'`.
   */
  jsonText?(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql;

  /**
   * Adjust a comparison between the text at a JSON path and plain values, for
   * the values the database would otherwise compare as something else.
   *
   * - PostgreSQL: a number is compared by size, not as text.
   * - MySQL: `true` / `false` are compared with the text of a JSON boolean.
   *
   * @param text - The result of `jsonExtract(…, true)`.
   * @param values - The values on the other side, in order.
   * @param ordering - True for `<`, `<=`, `>`, `>=` and BETWEEN.
   */
  jsonOperands?(
    text: Sql,
    values: readonly unknown[],
    ordering: boolean,
  ): { text: Sql; values: readonly unknown[] };

  /**
   * JSON containment check: does the sub-document at `path` contain `value`?
   *
   * - PostgreSQL: `column -> path @> value::jsonb`
   * - MySQL: `JSON_CONTAINS(column, JSON candidate, '$.path')`
   * - SQLite: a scalar equals the value at the path, or an element of the array
   *   there; throws for objects and arrays.
   */
  jsonContains(
    column: string,
    path: ReadonlyArray<string | number>,
    value: unknown,
    meta?: ColumnJsonMeta,
  ): Sql;

  /**
   * Key existence check on a JSON object located at `path`.
   *
   * - PostgreSQL: `jsonb_exists(column -> path, key)`
   * - MySQL: `JSON_CONTAINS_PATH(column, 'one', '$.path.key')`
   * - SQLite: `json_type(column, '$.path.key') IS NOT NULL`
   */
  jsonHasKey(
    column: string,
    path: ReadonlyArray<string | number>,
    key: string,
    meta?: ColumnJsonMeta,
  ): Sql;

  /** Array length at the given JSON path. Returns an integer scalar expression. */
  jsonArrayLength(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql;

  /** JSON type at the given path. Returns a text scalar expression (`'object'`, `'array'`, etc.). */
  jsonTypeOf(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql;

  /**
   * Dialect-specific SQL type name for a given {@link CastKind}. Used
   * by scalar `.stringValue()` / `.intValue()` / etc. helpers to render
   * `CAST(x AS <name>)` with the right portable type label.
   *
   * Mapping:
   *
   * | Kind      | MySQL      | PostgreSQL | SQLite  |
   * |-----------|------------|------------|---------|
   * | `string`  | `CHAR`     | `TEXT`     | `TEXT`  |
   * | `int`     | `SIGNED`   | `INTEGER`  | `INTEGER` |
   * | `long`    | `SIGNED`   | `BIGINT`   | `INTEGER` |
   * | `float`   | `DOUBLE`   | `DOUBLE PRECISION` | `REAL` |
   * | `boolean` | `UNSIGNED` | `BOOLEAN`  | `INTEGER` |
   */
  castTypeName(kind: CastKind): string;

  /**
   * Convert `value` to `kind`. Implement it for a kind that `CAST(value AS
   * <castTypeName>)` does not cover on every server: MySQL before 8.0.17 has no
   * cast to `DOUBLE`. `undefined` leaves the kind to the cast.
   */
  cast?(value: Sql, kind: CastKind): Sql | undefined;

  /**
   * Bind a plain value inside an expression. Implement it when the database
   * takes the type of a parameter from what stands next to it: PostgreSQL reads
   * `int_column + $1` as a sum of integers, and `CASE … THEN $1 END` as text.
   * Without it, the value is bound as it is.
   */
  bindValue?(value: unknown, typing: ValueTyping): Sql;

  /**
   * Round `value` to `digits` decimal places. Without it: `ROUND(value,
   * digits)`, which PostgreSQL has for `numeric` only.
   */
  round?(value: Sql, digits: number): Sql;

  /** The number of characters. Without it: `CHAR_LENGTH(value)`. */
  charLength?(value: Sql): Sql;

  /**
   * Render a case-sensitive substring-search position for `needle`
   * inside `haystack`, returning the SQL 1-based position (or `0` when
   * not found). The caller is expected to subtract 1 to match JS
   * `indexOf` semantics (0-based with `-1` for "not found").
   *
   * - PostgreSQL: `STRPOS(haystack, needle)`
   * - MySQL: `LOCATE(needle, haystack)`
   * - SQLite: `INSTR(haystack, needle)`
   */
  stringIndexOf(haystack: Sql, needle: Sql): Sql;

  /**
   * Render date addition: `value + n units` as a date/timestamp. A month or a
   * year later than the 31st is the last day of a shorter month.
   *
   * - PostgreSQL: `value + (N * INTERVAL '1 day')` (or similar)
   * - MySQL: `DATE_ADD(value, INTERVAL N DAY)`
   * - SQLite: `date()` / `datetime()` / `strftime()` with the modifier
   *   `+N days`, whichever keeps the form of the value, so that the result
   *   compares with stored dates.
   *
   * @param n can be negative for subtraction (`addDays(-7)`).
   */
  dateAdd(value: Sql, n: number, unit: DateAddUnit): Sql;

  /**
   * Render `dateDiff(a, b, unit)` — the number of whole units in `a - b`.
   *
   * - PostgreSQL: `TRUNC(EXTRACT(epoch FROM (a - b)) / factor)` or age()
   * - MySQL: `TIMESTAMPDIFF(UNIT, b, a)`
   * - SQLite: the difference of `julianday()` in milliseconds, or of the
   *   calendar months
   */
  dateDiff(a: Sql, b: Sql, unit: DateAddUnit): Sql;

  /**
   * A `date` column as an operand of {@link dateDiff}. Without it: the column.
   * PostgreSQL subtracts two dates to a number of days, not to an interval.
   */
  dayAsTimestamp?(column: Sql): Sql;

  /**
   * The current date. Without it: `CURRENT_DATE`. SQLite's is the day in UTC,
   * while a `date` column holds the local day.
   */
  currentDate?(): Sql;

  /**
   * The current point in time. Without it: `CURRENT_TIMESTAMP`. SQLite's has
   * another form than the text the ORM stores, and texts compare by their form.
   */
  currentTimestamp?(): Sql;

  /**
   * Render `RANDOM()` / `RAND()` — a scalar in `[0, 1)` (PG/SQLite) or
   * `[0, 1)` / engine-specific range. Wrap in `ORDER BY` for random
   * sampling.
   */
  random(): Sql;

  /**
   * Truncate a date/timestamp to the start of the requested calendar
   * unit — analogous to PostgreSQL's `date_trunc('week', ts)`.
   *
   * Engine mapping:
   * - PostgreSQL: `date_trunc('<unit>', value)` (ISO week starts Monday).
   * - MySQL: explicit equivalents — `DATE(value)` for day,
   *   `DATE(DATE_SUB(value, INTERVAL WEEKDAY(value) DAY))` for week
   *   (ISO-Monday-aligned), `DATE_FORMAT(value, '%Y-%m-01')` for month,
   *   etc.
   * - SQLite: `date(value, 'start of <unit>')` / strftime equivalents.
   *
   * Returns the truncated value as a date or timestamp (engine-specific —
   * callers that need a stable text form should cast or format explicitly).
   */
  dateTrunc(value: Sql, unit: DateTruncUnit): Sql;

  /**
   * Render a date/time component extraction on `value` — e.g.
   * `YEAR(col)` (MySQL), `EXTRACT(YEAR FROM col)` (PostgreSQL),
   * `CAST(strftime('%Y', col) AS INTEGER)` (SQLite).
   *
   * The `value` is pre-rendered (already a `Sql` fragment) so callers
   * can pass column references, other scalar expressions, or function
   * calls without worrying about dialect-specific quoting.
   *
   * Component mapping:
   * - `year`: 4-digit year
   * - `month`: 1–12
   * - `day`: alias of `dayOfMonth`, 1–31
   * - `hour`: 0–23
   * - `minute`: 0–59
   * - `second`: 0–59 (or 60 for leap seconds on some engines)
   * - `dayOfWeek`: engine-dependent encoding (MySQL 1=Sun…7=Sat,
   *   PostgreSQL 0=Sun…6=Sat, SQLite same as PG). Prefer explicit
   *   ISO-aware logic if portability matters.
   * - `dayOfMonth`: 1–31
   * - `dayOfYear`: 1–366
   * - `week`: engine-dependent week-of-year.
   */
  dateComponent(value: Sql, component: DateComponent): Sql;

  /**
   * Render a regular-expression match predicate `column ~/REGEXP pattern`.
   *
   * - PostgreSQL: `column ~ pattern` (ARE; inline `(?i)` etc. honored).
   * - MySQL/MariaDB: `column REGEXP pattern` (ICU; inline `(?i)` honored).
   * - SQLite: `column REGEXP pattern`, served by the `regexp` UDF that the
   *   SQLite connector registers (better-sqlite3 reserves the operator but
   *   ships no implementation).
   *
   * Flags are encoded as an inline `(?ims)` prefix on the bound pattern (see
   * `inlineFlagPrefix` in core/expressions/RegexPattern), so the value stays
   * a single parameter with no injection surface.
   *
   * @param column - Already-rendered column identifier fragment.
   * @param pattern - Regex source (without flags; flags arrive separately).
   * @param flags - Portable case-insensitive / multiline / dotAll flags.
   */
  regexMatch(column: Sql, pattern: string, flags: RegexMatchFlags): Sql;

  /**
   * Array predicate for an array-typed column — the {@link ArrayOperator}
   * selects PostgreSQL's `@>` (contains), `&&` (overlaps), or `<@` (contained
   * by). The value array is bound as a single parameter so node-postgres
   * serializes it to a typed array literal and PostgreSQL infers the element
   * type from the column (no `ARRAY[...]` construction or empty-array cast).
   *
   * - PostgreSQL: `column @>/&&/<@ $1`.
   * - MySQL / SQLite: no array column type — throws
   *   `OrmError(UNSUPPORTED_DATABASE)`.
   *
   * @param column - Already-rendered column identifier fragment.
   * @param operator - Which array operator to emit.
   * @param values - The value array (bound as one parameter).
   */
  arrayPredicate(column: Sql, operator: ArrayOperator, values: unknown[]): Sql;

  /**
   * Render an aggregate with a `FILTER (WHERE …)` clause — restrict which
   * rows an aggregate sees without a surrounding `GROUP BY` rewrite.
   *
   * - PostgreSQL / SQLite: native `FUNC(arg) FILTER (WHERE condition)`.
   * - MySQL: no native `FILTER`, so it is rewritten to the equivalent
   *   `FUNC(CASE WHEN condition THEN arg END)`. `COUNT(*)` substitutes the
   *   literal `1` for the argument because `*` is not a valid `CASE` result.
   *
   * Both forms agree on NULL semantics: `COUNT` returns `0` and `SUM` /
   * `AVG` / `MIN` / `MAX` return `NULL` when no row matches the predicate.
   *
   * @param opts - The aggregate pieces plus the already-resolved predicate.
   */
  aggregateFilter(opts: AggregateFilterOptions): Sql;

  /**
   * Row-wise maximum across the given arguments — the largest value in one
   * row, not an aggregate over rows.
   *
   * - PostgreSQL / MySQL / MariaDB: `GREATEST(a, b, …)`.
   * - SQLite: `MAX(a, b, …)` — the multi-argument scalar form, which is a
   *   different function from the single-argument `MAX()` aggregate.
   *
   * **NULL semantics differ by engine and are not normalized here.**
   * PostgreSQL skips NULL arguments and returns the largest non-NULL value;
   * MySQL and SQLite return NULL if *any* argument is NULL. Wrap the
   * nullable arguments in `coalesce()` when a portable result is needed.
   *
   * @param args - At least two already-rendered argument fragments.
   */
  greatest(args: readonly Sql[]): Sql;

  /**
   * Row-wise minimum across the given arguments — the counterpart to
   * {@link greatest}, with the same engine mapping (`LEAST` / `MIN`) and the
   * same unnormalized NULL semantics.
   *
   * @param args - At least two already-rendered argument fragments.
   */
  least(args: readonly Sql[]): Sql;
}

/**
 * Inputs to {@link DialectExpression.aggregateFilter}. The query layer
 * resolves the aggregate argument and the predicate to `Sql` fragments
 * before handing them over so dialects only decide the surrounding syntax.
 */
/**
 * Portable regex flags passed to {@link DialectExpression.regexMatch}. Mirrors
 * the JS `RegExp` flags that map cleanly to SQL engines. `caseInsensitive`
 * is consistent everywhere; `multiline` / `dotAll` carry engine-specific
 * newline semantics.
 */
export interface RegexMatchFlags {
  readonly caseInsensitive: boolean;
  readonly multiline: boolean;
  readonly dotAll: boolean;
}

/**
 * PostgreSQL array operators passed to {@link DialectExpression.arrayPredicate}:
 * `contains` (`@>`), `overlaps` (`&&`), `containedBy` (`<@`).
 */
export type ArrayOperator = "contains" | "overlaps" | "containedBy";

export interface AggregateFilterOptions {
  /** Aggregate function name, e.g. `"COUNT"` / `"SUM"`. */
  func: string;
  /** Rendered aggregate argument (a column, scalar expression, or `*`). */
  arg: Sql;
  /** True when the argument is the `*` wildcard (`COUNT(*)`). */
  isStar: boolean;
  /** Whether the aggregate is `DISTINCT`. */
  distinct: boolean;
  /** Already-resolved `WHERE` predicate fragment (carries bound values). */
  condition: Sql;
}

/**
 * Options for {@link DialectExpression.fullTextSearch}.
 *
 * `language` applies to PostgreSQL only (text search config, default
 * `"english"`). `mode` applies to MySQL only and selects between
 * `IN BOOLEAN MODE` (default) and `IN NATURAL LANGUAGE MODE`.
 */
export interface FullTextSearchOptions {
  /** PostgreSQL text search configuration. Default: `"english"`. */
  language?: string;
  /** MySQL match mode. Default: `"boolean"`. */
  mode?: "natural" | "boolean";
}

/**
 * Supported CAST target kinds for the `.stringValue()` /
 * `.intValue()` / `.bigintValue()` family. Resolved to a dialect-
 * specific SQL type name by {@link DialectExpression.castTypeName}.
 */
export type CastKind =
  | "string"
  | "int"
  | "long"
  | "float"
  | "boolean"
  | "bigint";

/**
 * @internal What gives a plain value its type in {@link DialectExpression.bindValue}.
 *
 * - `inferred`: another operand, as in `column + value`.
 * - `own`: the value itself, as in a `CASE` whose results are all values.
 * - `text`: the function it is passed to, which joins texts.
 */
export type ValueTyping = "inferred" | "own" | "text";

/**
 * Supported units for `dateAdd` / `dateDiff` helpers. Day, month,
 * year are calendar-aware where the engine supports it; hour, minute,
 * second are straight time deltas.
 */
export type DateAddUnit =
  | "year"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second";

/**
 * Supported date-component extraction kinds. Resolved to dialect-
 * specific SQL by {@link DialectExpression.dateComponent}.
 */
export type DateComponent =
  | "year"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second"
  | "dayOfWeek"
  | "dayOfMonth"
  | "dayOfYear"
  | "week";

/**
 * Truncation granularities for {@link DialectExpression.dateTrunc}. `week`
 * follows the ISO convention (Monday). Sub-second units are not supported —
 * engine support is too fragmented to make a portable promise.
 */
export type DateTruncUnit =
  | "year"
  | "quarter"
  | "month"
  | "week"
  | "day"
  | "hour"
  | "minute"
  | "second";

/** Singleton cache — implementations are stateless. */
const cache = new Map<DialectName, DialectExpression>();

/**
 * Creates or retrieves a cached {@link DialectExpression} for the given dialect.
 *
 * Follows the same factory pattern as `createColumnDefinitionBuilder()`.
 */
export function createDialectExpression(
  dialect: DialectName,
): DialectExpression {
  let expr = cache.get(dialect);
  if (!expr) {
    switch (dialect) {
      case "postgres":
        expr = new PostgresExpression();
        break;
      case "mysql":
        expr = new MySqlExpression();
        break;
      case "sqlite":
        expr = new SqliteExpression();
        break;
      default:
        throw unsupportedDialect(dialect);
    }
    cache.set(dialect, expr);
  }
  return expr;
}

/** An unknown dialect must not be cached as `undefined` for later callers. */
function unsupportedDialect(dialect: never): OrmError {
  return new OrmError(
    OrmErrorCode.UNSUPPORTED_DATABASE,
    `No SQL expression dialect for "${String(dialect)}".`,
    'Use one of "mysql", "postgres" or "sqlite".',
  );
}

/** @internal Reset cache. For testing only. */
export function resetDialectExpressionCache(): void {
  cache.clear();
}
