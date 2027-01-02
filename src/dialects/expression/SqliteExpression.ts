import sql, { raw, join, empty } from "../../utils/sqlTag";
import type { Sql } from "../../utils/sqlTag";
import { inlineFlagPrefix } from "../../core/expressions/RegexPattern";
import type {
  AggregateFilterOptions,
  ArrayOperator,
  CastKind,
  ColumnJsonMeta,
  DateAddUnit,
  DateComponent,
  DateTruncUnit,
  DialectExpression,
  FullTextSearchOptions,
  RegexMatchFlags,
} from "../DialectExpression";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { buildJsonPathString } from "./MySqlExpression";

/** The format of the text the ORM stores for a `Date`: UTC with milliseconds. */
const STORED_INSTANT = "'%Y-%m-%dT%H:%M:%fZ'";

/** What a result of `dateAdd()` is made of, for the next step of a chain. */
const added = new WeakMap<Sql, { value: Sql; modifiers: Sql[]; wholeDays: boolean }>();

export class SqliteExpression implements DialectExpression {
  readonly dialect = "sqlite" as const;

  /**
   * SQLite LIKE is case-insensitive for ASCII characters by default.
   *
   * Note: For Unicode characters, SQLite LIKE is case-sensitive.
   */
  ilike(column: string, value: string): Sql {
    return sql`${raw(column)} LIKE ${value}`;
  }

  /**
   * Guaranteed case-insensitive LIKE. SQLite's built-in LIKE is ASCII-only
   * case-folding; wrapping in `LOWER()` extends coverage for ASCII values
   * consistently with MySQL's fallback. Non-ASCII Unicode still requires
   * the ICU extension — documented on the `*IgnoreCase` helpers.
   */
  caseInsensitiveLike(column: string, pattern: string): Sql {
    return sql`LOWER(${raw(column)}) LIKE LOWER(${pattern}) ESCAPE ${"\\"}`;
  }

  fullTextSearch(
    _columns: string | readonly string[],
    _query: string,
    _optionsOrLanguage?: string | FullTextSearchOptions,
  ): Sql {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_DATABASE,
      "Full-text search via the query builder is not supported for SQLite. " +
        "Use SQLite FTS5 virtual tables with raw queries instead.",
    );
  }

  jsonExtract(
    column: string,
    path: ReadonlyArray<string | number>,
    _asText: boolean,
    _meta?: ColumnJsonMeta,
  ): Sql {
    // SQLite's json_extract returns SQL-typed values (text for strings, integer
    // for numbers, etc.), so the asText distinction is not applicable.
    if (path.length === 0) {
      return sql`${raw(column)}`;
    }
    const p = buildJsonPathString(path);
    return sql`json_extract(${raw(column)}, ${p})`;
  }

  jsonContains(
    column: string,
    path: ReadonlyArray<string | number>,
    value: unknown,
    _meta?: ColumnJsonMeta,
  ): Sql {
    // SQLite has no native JSON containment operator. A scalar is looked up in
    // the array at the path, or compared with the scalar there; for
    // objects/arrays we refuse rather than silently producing wrong results.
    if (value === null || typeof value === "object") {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_DATABASE,
        "jsonContains() with object/array values is not supported on SQLite. " +
          "Use scalar equality (e.g. metadata.profile.role.eq('admin')) or raw SQL.",
      );
    }
    const p = buildJsonPathString(path);
    const scalar = value as string | number | boolean;
    const element = sql`EXISTS (SELECT 1 FROM json_each(${raw(column)}, ${p}) AS "element" WHERE "element"."value" = ${scalar})`;
    return sql`CASE json_type(${raw(column)}, ${p}) WHEN 'array' THEN ${element} ELSE json_extract(${raw(column)}, ${p}) = ${scalar} END`;
  }

  jsonHasKey(
    column: string,
    path: ReadonlyArray<string | number>,
    key: string,
    _meta?: ColumnJsonMeta,
  ): Sql {
    const p = buildJsonPathString([...path, key]);
    // json_type(), because json_extract() is NULL for a key that holds null.
    return sql`json_type(${raw(column)}, ${p}) IS NOT NULL`;
  }

  jsonArrayLength(
    column: string,
    path: ReadonlyArray<string | number>,
    _meta?: ColumnJsonMeta,
  ): Sql {
    if (path.length === 0) {
      return sql`json_array_length(${raw(column)})`;
    }
    const p = buildJsonPathString(path);
    return sql`json_array_length(${raw(column)}, ${p})`;
  }

  jsonTypeOf(
    column: string,
    path: ReadonlyArray<string | number>,
    _meta?: ColumnJsonMeta,
  ): Sql {
    if (path.length === 0) {
      return sql`json_type(${raw(column)})`;
    }
    const p = buildJsonPathString(path);
    return sql`json_type(${raw(column)}, ${p})`;
  }

  castTypeName(kind: CastKind): string {
    switch (kind) {
      case "string":
        return "TEXT";
      case "int":
      case "long":
      case "bigint":
        // SQLite INTEGER is already 64-bit.
        return "INTEGER";
      case "float":
        return "REAL";
      case "boolean":
        return "INTEGER";
    }
  }

  charLength(value: Sql): Sql {
    return sql`LENGTH(${value})`;
  }

  stringIndexOf(haystack: Sql, needle: Sql): Sql {
    return sql`INSTR(${haystack}, ${needle})`;
  }

  dateAdd(value: Sql, n: number, unit: DateAddUnit): Sql {
    // A chain such as `.addMonths(1).addDays(-1)` is one call with each modifier.
    const start = added.get(value) ?? { value, modifiers: [], wholeDays: true };
    const modifiers = [...start.modifiers, sql`${sqliteModifier(n, unit)}`];
    const months = unit === "month" ? n : unit === "year" ? n * 12 : 0;
    if (months !== 0 && Number.isInteger(months)) {
      modifiers.push(backToLastDay([start.value, ...start.modifiers], months));
    }
    const days = unit === "day" || unit === "month" || unit === "year";
    const wholeDays = start.wholeDays && days && Number.isInteger(n);

    // Texts compare by their form, so the result keeps that of the value: a day,
    // or the text the ORM stores for a `Date`.
    const args = join([start.value, ...modifiers], ", ");
    const day = wholeDays ? sql`WHEN 10 THEN date(${args}) ` : empty;
    const result = sql`CASE LENGTH(${start.value}) ${day}WHEN 24 THEN strftime(${raw(STORED_INSTANT)}, ${args}) ELSE datetime(${args}) END`;
    added.set(result, { value: start.value, modifiers, wholeDays });
    return result;
  }

  dateDiff(a: Sql, b: Sql, unit: DateAddUnit): Sql {
    if (unit === "year" || unit === "month") {
      const months = wholeMonths(a, b);
      return unit === "month" ? months : sql`(${months} / 12)`;
    }
    // julianday() is a float: rounded to the millisecond it holds, and only then
    // divided, as integers, so that 10 minutes are not 9.
    const elapsed = sql`CAST(ROUND((julianday(${a}) - julianday(${b})) * 86400000) AS INTEGER)`;
    return sql`(${elapsed} / ${raw(String(millisecondsPerUnit(unit)))})`;
  }

  currentDate(): Sql {
    return sql`date('now', 'localtime')`;
  }

  currentTimestamp(): Sql {
    return sql`strftime(${raw(STORED_INSTANT)}, 'now')`;
  }

  random(): Sql {
    return sql`RANDOM()`;
  }

  dateTrunc(value: Sql, unit: DateTruncUnit): Sql {
    // SQLite has no `date_trunc`, but `date()` + the `start of …` /
    // `weekday 0` modifiers cover the common cases. Quarter falls back
    // to month-of-quarter math via strftime.
    switch (unit) {
      case "year":
        return sql`date(${value}, 'start of year')`;
      case "quarter":
        // Truncate to the first day of the quarter: start of year + 3 * floor((month-1)/3) months.
        return sql`date(${value}, 'start of year', '+' || ((CAST(strftime('%m', ${value}) AS INTEGER) - 1) / 3 * 3) || ' months')`;
      case "month":
        return sql`date(${value}, 'start of month')`;
      case "week":
        // ISO week starts Monday. SQLite's `%w` is 0=Sunday..6=Saturday,
        // so `(w + 6) % 7` gives the 0-based weekday with Monday=0;
        // subtract that many days to land on Monday.
        return sql`date(${value}, '-' || ((CAST(strftime('%w', ${value}) AS INTEGER) + 6) % 7) || ' days')`;
      case "day":
        return sql`date(${value}, 'start of day')`;
      case "hour":
        return sql`strftime('%Y-%m-%d %H:00:00', ${value})`;
      case "minute":
        return sql`strftime('%Y-%m-%d %H:%M:00', ${value})`;
      case "second":
        return sql`strftime('%Y-%m-%d %H:%M:%S', ${value})`;
    }
  }

  dateComponent(value: Sql, component: DateComponent): Sql {
    const format = sqliteStrftimeFormat(component);
    return sql`CAST(strftime(${format}, ${value}) AS INTEGER)`;
  }

  aggregateFilter(opts: AggregateFilterOptions): Sql {
    // SQLite (>= 3.30) supports the SQL-standard FILTER clause natively.
    const { func, arg, distinct, condition } = opts;
    const body = distinct ? sql`DISTINCT ${arg}` : arg;
    return sql`${raw(func)}(${body}) FILTER (WHERE ${condition})`;
  }

  regexMatch(column: Sql, pattern: string, flags: RegexMatchFlags): Sql {
    // SQLite reserves REGEXP but ships no engine — SqliteConnector registers
    // a `regexp` UDF that runs the pattern (inline `(?ims)` prefix included)
    // through a JS RegExp.
    return sql`${column} REGEXP ${inlineFlagPrefix(flags) + pattern}`;
  }

  arrayPredicate(
    _column: Sql,
    _operator: ArrayOperator,
    _values: unknown[],
  ): Sql {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_DATABASE,
      "Array operators (@>, &&, <@) are PostgreSQL-only — SQLite has no array " +
        "column type. Model the data as a JSON array and use the JSON path " +
        "DSL (e.g. col.contains(...)), or a junction table.",
    );
  }

  greatest(args: readonly Sql[]): Sql {
    // SQLite spells the row-wise maximum `MAX(a, b, …)`. With two or more
    // arguments this resolves to the scalar function, not the single-argument
    // MAX() aggregate. Like MySQL, it returns NULL if any argument is NULL.
    return sql`MAX(${join([...args], ", ")})`;
  }

  least(args: readonly Sql[]): Sql {
    return sql`MIN(${join([...args], ", ")})`;
  }
}

function sqliteModifier(n: number, unit: DateAddUnit): string {
  const sign = n >= 0 ? "+" : "-";
  const abs = Math.abs(n);
  const noun =
    unit === "year"
      ? "years"
      : unit === "month"
        ? "months"
        : unit === "day"
          ? "days"
          : unit === "hour"
            ? "hours"
            : unit === "minute"
              ? "minutes"
              : "seconds";
  return `${sign}${abs} ${noun}`;
}

/**
 * The modifier that takes a date back to the last day of its month. SQLite counts
 * a month after January 31st into March; the other databases stop at the end of
 * February.
 */
function backToLastDay(date: Sql[], months: number): Sql {
  const day = sql`strftime('%d', ${join(date, ", ")})`;
  const last = sql`strftime('%d', ${join(date, ", ")}, 'start of month', ${sqliteModifier(months + 1, "month")}, '-1 day')`;
  return sql`'-' || MAX(0, ${day} - ${last}) || ' days'`;
}

/** The whole calendar months in `a - b`, as TIMESTAMPDIFF(MONTH) counts them. */
function wholeMonths(a: Sql, b: Sql): Sql {
  const month = (v: Sql) => sql`(strftime('%Y', ${v}) * 12 + strftime('%m', ${v}))`;
  const rest = (v: Sql) => sql`strftime('%d %H:%M:%f', ${v})`;
  const forward = sql`julianday(${a}) >= julianday(${b})`;
  return sql`(${month(a)} - ${month(b)} - (${forward} AND ${rest(a)} < ${rest(b)}) + (NOT (${forward}) AND ${rest(a)} > ${rest(b)}))`;
}

function millisecondsPerUnit(unit: "day" | "hour" | "minute" | "second"): number {
  return { day: 86400000, hour: 3600000, minute: 60000, second: 1000 }[unit];
}

function sqliteStrftimeFormat(component: DateComponent): string {
  switch (component) {
    case "year":
      return "%Y";
    case "month":
      return "%m";
    case "day":
    case "dayOfMonth":
      return "%d";
    case "hour":
      return "%H";
    case "minute":
      return "%M";
    case "second":
      return "%S";
    case "dayOfWeek":
      // strftime %w: 0=Sunday..6=Saturday (matches PG DOW for 0..6).
      return "%w";
    case "dayOfYear":
      return "%j";
    case "week":
      // %W = week 0..53 (Monday as first day). Closest portable match.
      return "%W";
  }
}
