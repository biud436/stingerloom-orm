import sql, { raw, join } from "../../utils/sqlTag";
import type { Sql, RawValue } from "../../utils/sqlTag";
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
  ValueTyping,
} from "../DialectExpression";
import { inlineFlagPrefix } from "../../core/expressions/RegexPattern";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * A SQL literal: the pattern of a text that is a JSON number, as a whole. It
 * spells an optional part `{0,1}`, because the connector rewrites every `?`
 * into a placeholder.
 */
const NUMBER_TEXT = "'^(-{0,1}[0-9]+([.][0-9]+){0,1}([eE][-+]{0,1}[0-9]+){0,1})$'";

export class PostgresExpression implements DialectExpression {
  readonly dialect = "postgres" as const;

  ilike(column: string, value: string): Sql {
    return sql`${raw(column)} ILIKE ${value}`;
  }

  caseInsensitiveLike(column: string, pattern: string): Sql {
    return sql`${raw(column)} ILIKE ${pattern} ESCAPE ${"\\"}`;
  }

  fullTextSearch(
    columns: string | readonly string[],
    query: string,
    optionsOrLanguage?: string | FullTextSearchOptions,
  ): Sql {
    const cols = Array.isArray(columns) ? columns : [columns as string];
    const opts: FullTextSearchOptions =
      typeof optionsOrLanguage === "string"
        ? { language: optionsOrLanguage }
        : (optionsOrLanguage ?? {});
    const lang = opts.language ?? "english";
    // Single-column path stays bare so an existing GIN index on
    // `to_tsvector('lang', col)` continues to match.
    if (cols.length === 1) {
      return sql`to_tsvector(${lang}, ${raw(cols[0])}) @@ plainto_tsquery(${lang}, ${query})`;
    }
    const parts = cols.map((c) => sql`COALESCE(${raw(c)}, '')`);
    let concat: Sql = parts[0];
    for (let i = 1; i < parts.length; i++) {
      concat = sql`${concat} || ' ' || ${parts[i]}`;
    }
    return sql`to_tsvector(${lang}, ${concat}) @@ plainto_tsquery(${lang}, ${query})`;
  }

  /**
   * Build `ARRAY[$1, $2, ...]::text[]` from path segments. Used as fallback
   * for multi-segment paths where chained `->` would allocate intermediate
   * jsonb subtrees.
   */
  private pathArray(path: ReadonlyArray<string | number>): Sql {
    const segs = path.map((s) => sql`${String(s)}`);
    return sql`ARRAY[${join(segs, ", ")}]::text[]`;
  }

  /**
   * Navigate `path` starting at `column` using chained `->` operators,
   * returning the final jsonb sub-document. For jsonb columns this is
   * friendlier to expression-GIN indexes than `#>` on an ARRAY path and
   * lets numeric segments bind as integer array-index access.
   *
   * String segments are parameterized (safe for user-supplied keys).
   * Numeric segments are inlined as integer literals — otherwise node-pg
   * sends them with no type hint and PG falls back to the `jsonb -> text`
   * overload, which returns NULL against an array. Inlining is safe
   * because numeric segments originate from bounded JS integers
   * (`parseJsonPath` numeric indices / numeric proxy keys), never from
   * free-form user text.
   *
   * An empty path is the column itself.
   */
  private navigateJsonb(column: string, path: ReadonlyArray<string | number>): Sql {
    let acc: Sql = sql`${raw(column)}`;
    for (const seg of path) {
      acc = this.arrowStep(acc, seg, "->");
    }
    return acc;
  }

  /** @internal Append a single `-> seg` or `->> seg` hop. */
  private arrowStep(acc: Sql, seg: string | number, op: "->" | "->>"): Sql {
    if (typeof seg === "number") {
      // Integer literal — see `navigateJsonb` for the rationale.
      return sql`${acc} ${raw(op)} ${raw(String(Math.trunc(seg)))}`;
    }
    return sql`${acc} ${raw(op)} ${seg}`;
  }

  jsonExtract(
    column: string,
    path: ReadonlyArray<string | number>,
    asText: boolean,
    meta?: ColumnJsonMeta,
  ): Sql {
    if (path.length === 0) {
      return sql`${raw(column)}`;
    }
    // Single-segment fast path: use native -> / ->> operators. Works on both
    // json and jsonb, parameterizes one value instead of an N-element ARRAY,
    // and on jsonb is matchable against expression indexes like
    // `CREATE INDEX ON t USING gin ((profile -> 'tags'))`.
    if (path.length === 1) {
      const op = asText ? "->>" : "->";
      return this.arrowStep(sql`${raw(column)}`, path[0], op);
    }
    // Multi-segment on jsonb: chain `->` for nested navigation, then coerce
    // the final hop to text with `->>` when `asText` is requested. Chained
    // `->` preserves expression-GIN applicability on prefix subpaths.
    if (meta?.dbType === "jsonb") {
      const head = path.slice(0, -1);
      const tail = path[path.length - 1];
      const base = this.navigateJsonb(column, head);
      const tailOp = asText ? "->>" : "->";
      return this.arrowStep(base, tail, tailOp);
    }
    // Multi-segment on json (or unknown storage): keep #>>/#> with ARRAY
    // since native `@>` / expression GIN don't apply to json.
    const op = asText ? "#>>" : "#>";
    return sql`${raw(column)} ${raw(op)} ${this.pathArray(path)}`;
  }

  /**
   * The sub-document at `path` as `jsonb`. The containment operator and the
   * `jsonb_*` functions take no `json` value, so a `json` column is cast.
   */
  private jsonbAt(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql {
    if (meta?.dbType === "jsonb") {
      return this.navigateJsonb(column, path);
    }
    if (path.length === 0) {
      return sql`${raw(column)}::jsonb`;
    }
    return sql`(${this.jsonExtract(column, path, false, meta)})::jsonb`;
  }

  jsonOperands(
    text: Sql,
    values: readonly unknown[],
    ordering: boolean,
  ): { text: Sql; values: readonly unknown[] } {
    const numeric = values.every((v) => typeof v === "number" || typeof v === "bigint");
    if (!ordering || !numeric) {
      return { text, values };
    }
    // `->>` yields text, and as text '9' sorts after '18'. Text that is not a
    // number becomes NULL, where a bare cast would fail the whole query.
    return { text: sql`substring(${text} from ${raw(NUMBER_TEXT)})::numeric`, values };
  }

  jsonContains(
    column: string,
    path: ReadonlyArray<string | number>,
    value: unknown,
    meta?: ColumnJsonMeta,
  ): Sql {
    // Chained `-> ` navigation on jsonb (`col -> 'k'`, `col -> 'a' -> 'b'`) so
    // prefix subpaths can be matched against expression-GIN indexes like
    // `CREATE INDEX ON t USING gin ((profile -> 'tags'))`.
    const base = this.jsonbAt(column, path, meta);
    // `to_jsonb(scalar)` binds the scalar as its native pg type and wraps it
    // without parsing a JSON literal — cheaper and placeholder-safe vs the
    // `'"x"'::jsonb` form. Only applied to true scalars; objects and arrays
    // still go through JSON.stringify + ::jsonb cast.
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return sql`${base} @> ${this.toJsonbScalar(value)}`;
    }
    return sql`${base} @> ${JSON.stringify(value)}::jsonb`;
  }

  /**
   * `to_jsonb($1)` where $1 is a plain node-pg parameter fails with
   * "could not determine polymorphic type because input has type unknown":
   * the function is `to_jsonb(anyelement)` and node-pg does not infer a
   * concrete type for bare scalar parameters. Cast the placeholder to the
   * matching pg type so the polymorphic resolver can pick the overload.
   */
  private toJsonbScalar(value: string | number | boolean): Sql {
    if (typeof value === "number") {
      return sql`to_jsonb(${value}::numeric)`;
    }
    if (typeof value === "boolean") {
      return sql`to_jsonb(${value}::bool)`;
    }
    return sql`to_jsonb(${value}::text)`;
  }

  jsonHasKey(
    column: string,
    path: ReadonlyArray<string | number>,
    key: string,
    meta?: ColumnJsonMeta,
  ): Sql {
    // Use `jsonb_exists()` rather than the `?` operator: the operator collides
    // with sql-template-tag's `?` parameter placeholder, which the Postgres
    // connector rewrites to `$N` unconditionally.
    return sql`jsonb_exists(${this.jsonbAt(column, path, meta)}, ${key})`;
  }

  jsonArrayLength(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql {
    return sql`jsonb_array_length(${this.jsonbAt(column, path, meta)})`;
  }

  jsonTypeOf(
    column: string,
    path: ReadonlyArray<string | number>,
    meta?: ColumnJsonMeta,
  ): Sql {
    return sql`jsonb_typeof(${this.jsonbAt(column, path, meta)})`;
  }

  castTypeName(kind: CastKind): string {
    switch (kind) {
      case "string":
        return "TEXT";
      case "int":
        return "INTEGER";
      case "long":
      case "bigint":
        return "BIGINT";
      case "float":
        return "DOUBLE PRECISION";
      case "boolean":
        return "BOOLEAN";
    }
  }

  bindValue(value: unknown, typing: ValueTyping): Sql {
    const param = sql`${value as RawValue}`;
    if (value === null || value === undefined) return param;
    const type = typing === "text" ? "text" : parameterType(value, typing === "own");
    return type ? sql`${param}::${raw(type)}` : param;
  }

  round(value: Sql, digits: number): Sql {
    return sql`ROUND(CAST(${value} AS NUMERIC), ${digits})`;
  }

  stringIndexOf(haystack: Sql, needle: Sql): Sql {
    return sql`STRPOS(${haystack}, ${needle})`;
  }

  dateAdd(value: Sql, n: number, unit: DateAddUnit): Sql {
    // `value + (N * INTERVAL '1 unit')` — the literal is injected as
    // raw SQL because PostgreSQL does not accept a parameter for the
    // INTERVAL type specifier.
    const literal = pgIntervalLiteral(unit);
    return sql`(${value} + (${n} * INTERVAL ${raw(literal)}))`;
  }

  dateDiff(a: Sql, b: Sql, unit: DateAddUnit): Sql {
    if (unit === "year") {
      return sql`CAST(EXTRACT(YEAR FROM age(${a}, ${b})) AS INTEGER)`;
    }
    if (unit === "month") {
      return sql`CAST(
        EXTRACT(YEAR FROM age(${a}, ${b})) * 12
        + EXTRACT(MONTH FROM age(${a}, ${b}))
      AS INTEGER)`;
    }
    // A literal, not a parameter, so that SELECT and GROUP BY hold the same text.
    const factor = raw(String(secondsPerUnit(unit)));
    return sql`CAST(TRUNC(EXTRACT(EPOCH FROM (${a} - ${b})) / ${factor}) AS INTEGER)`;
  }

  dayAsTimestamp(column: Sql): Sql {
    return sql`CAST(${column} AS TIMESTAMP)`;
  }

  random(): Sql {
    return sql`RANDOM()`;
  }

  dateTrunc(value: Sql, unit: DateTruncUnit): Sql {
    // `date_trunc` accepts the unit only as a string literal — bind it
    // as a parameter so PostgreSQL handles the quoting.
    return sql`date_trunc(${unit}, ${value})`;
  }

  dateComponent(value: Sql, component: DateComponent): Sql {
    // PostgreSQL EXTRACT returns a numeric — cast to integer so
    // downstream comparisons stay on integer arithmetic.
    const field = pgExtractField(component);
    return sql`CAST(EXTRACT(${raw(field)} FROM ${value}) AS INTEGER)`;
  }

  aggregateFilter(opts: AggregateFilterOptions): Sql {
    // PostgreSQL supports the SQL-standard FILTER clause natively.
    const { func, arg, distinct, condition } = opts;
    const body = distinct ? sql`DISTINCT ${arg}` : arg;
    return sql`${raw(func)}(${body}) FILTER (WHERE ${condition})`;
  }

  regexMatch(column: Sql, pattern: string, flags: RegexMatchFlags): Sql {
    // PostgreSQL ARE: `~` matches, inline `(?ims)` options handled natively.
    return sql`${column} ~ ${inlineFlagPrefix(flags) + pattern}`;
  }

  arrayPredicate(
    column: Sql,
    operator: ArrayOperator,
    values: unknown[],
  ): Sql {
    // Bind the array as one parameter — node-postgres serializes a JS array
    // to a PG array literal, and PostgreSQL infers the element type from the
    // column, so there is no ARRAY[...] construction or empty-array cast.
    const op =
      operator === "contains" ? "@>" : operator === "overlaps" ? "&&" : "<@";
    // The whole array is one bound parameter (not expanded) — node-postgres
    // serializes it to a PG array literal.
    return sql`${column} ${raw(op)} ${values as unknown as RawValue}`;
  }

  greatest(args: readonly Sql[]): Sql {
    // PostgreSQL's GREATEST skips NULL arguments — a NULL only comes back
    // when every argument is NULL. MySQL and SQLite differ; the divergence
    // is documented on the interface rather than papered over here.
    return sql`GREATEST(${join([...args], ", ")})`;
  }

  least(args: readonly Sql[]): Sql {
    return sql`LEAST(${join([...args], ", ")})`;
  }
}

const INT4_MAX = 2147483647;

/**
 * The type a parameter needs, or `undefined` when PostgreSQL may infer it. An
 * operand beside an integer is inferred as `integer`, which a fraction or a
 * larger number does not fit. Nothing is inferred for a value that stands
 * `alone`.
 */
function parameterType(value: unknown, alone: boolean): string | undefined {
  if (typeof value === "number" || typeof value === "bigint") {
    if (typeof value === "number" && !Number.isInteger(value)) {
      if (Number.isFinite(value)) return "numeric";
      return alone ? "double precision" : undefined;
    }
    const size = value < 0 ? -value : value;
    if (size <= INT4_MAX) return alone ? "integer" : undefined;
    return size <= Number.MAX_SAFE_INTEGER ? "bigint" : "numeric";
  }
  if (!alone) return undefined;
  if (typeof value === "boolean") return "boolean";
  return value instanceof Date ? "timestamptz" : undefined;
}

function pgIntervalLiteral(unit: DateAddUnit): string {
  switch (unit) {
    case "year":
      return "'1 year'";
    case "month":
      return "'1 month'";
    case "day":
      return "'1 day'";
    case "hour":
      return "'1 hour'";
    case "minute":
      return "'1 minute'";
    case "second":
      return "'1 second'";
  }
}

function secondsPerUnit(unit: DateAddUnit): number {
  switch (unit) {
    case "day":
      return 86400;
    case "hour":
      return 3600;
    case "minute":
      return 60;
    case "second":
      return 1;
    default:
      // Should only fire for "year" / "month" callers that fall through to
      // this helper instead of the dedicated month/year branches above.
      throw new OrmError(
        OrmErrorCode.INVALID_QUERY,
        `dateDiff(unit=${unit as string}) cannot be emulated as a fixed-seconds-per-unit ` +
          "computation on PostgreSQL — month/year length is variable. Use the dedicated " +
          "'year' or 'month' branch in PostgresExpression.dateDiff, or pre-compute the " +
          "interval and CAST yourself.",
      );
  }
}

function pgExtractField(component: DateComponent): string {
  switch (component) {
    case "year":
      return "YEAR";
    case "month":
      return "MONTH";
    case "day":
    case "dayOfMonth":
      return "DAY";
    case "hour":
      return "HOUR";
    case "minute":
      return "MINUTE";
    case "second":
      return "SECOND";
    case "dayOfWeek":
      return "DOW";
    case "dayOfYear":
      return "DOY";
    case "week":
      return "WEEK";
  }
}
