import "reflect-metadata";
import sql, { type Sql } from "sql-template-tag";
import { Expressions } from "../../../src/core/expressions/LogicalCondition";
import { makeJsonPathExpression } from "../../../src/core/expressions/JsonPathExpression";
import { OrmErrorCode } from "../../../src/errors/OrmErrorCode";
import { runGoldenMatrix, type GoldenCase } from "./harness";

/**
 * Golden SQL — JSON path conditions + EXISTS subquery conditions.
 *
 * JSON access is where the three drivers diverge the most: PostgreSQL uses
 * native `->` / `#>>` operators, MySQL uses `JSON_EXTRACT` with a `$.path`
 * string, SQLite uses `json_extract`. EXISTS rendering is dialect-agnostic
 * but must preserve the inner subquery's bound parameters.
 */

/**
 * Minimal `SelectQueryBuilder`-like stub: `Expressions.exists()` only needs
 * an object exposing `toSql()` + `getSql()` (duck-typed via `isSubqueryLike`).
 */
function fakeSubquery(fragment: Sql): { toSql(): Sql; getSql(): unknown } {
  return {
    toSql: () => fragment,
    getSql: () => ({ text: fragment.sql, values: fragment.values }),
  };
}

const jsonCases: GoldenCase[] = [
  {
    name: "single-segment path equality",
    build: () =>
      makeJsonPathExpression("u.profile", []).path("role").eq("admin"),
    postgres: {
      text: '"u"."profile" ->> ? = ?',
      values: ["role", "admin"],
    },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) = ?",
      values: ["$.role", "admin"],
    },
    sqlite: {
      text: 'json_extract("u"."profile", ?) = ?',
      values: ["$.role", "admin"],
    },
  },
  {
    name: "multi-segment path equality",
    build: () =>
      makeJsonPathExpression("u.profile", [])
        .path("address.city")
        .eq("Seoul"),
    postgres: {
      text: '"u"."profile" #>> ARRAY[?, ?]::text[] = ?',
      values: ["address", "city", "Seoul"],
    },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) = ?",
      values: ["$.address.city", "Seoul"],
    },
    sqlite: {
      text: 'json_extract("u"."profile", ?) = ?',
      values: ["$.address.city", "Seoul"],
    },
  },
  {
    name: "hasKey at the document root",
    build: () => makeJsonPathExpression("u.profile", []).hasKey("email"),
    postgres: {
      // Without column metadata the column may be json, which has no operators
      // of its own, so it is cast; on a jsonb column the cast does nothing.
      text: 'jsonb_exists("u"."profile"::jsonb, ?)',
      values: ["email"],
    },
    mysql: {
      text: "JSON_CONTAINS_PATH(`u`.`profile`, 'one', ?)",
      values: ["$.email"],
    },
    sqlite: {
      text: 'json_type("u"."profile", ?) IS NOT NULL',
      values: ["$.email"],
    },
  },
  {
    name: "arrayLength comparison",
    build: () =>
      makeJsonPathExpression("u.profile", [])
        .path("tags")
        .arrayLength()
        .gte(3),
    postgres: {
      text: 'jsonb_array_length(("u"."profile" -> ?)::jsonb) >= ?',
      values: ["tags", 3],
    },
    mysql: {
      text: "JSON_LENGTH(`u`.`profile`, ?) >= ?",
      values: ["$.tags", 3],
    },
    sqlite: {
      text: 'json_array_length("u"."profile", ?) >= ?',
      values: ["$.tags", 3],
    },
  },
  {
    name: "path IS NULL",
    build: () =>
      makeJsonPathExpression("u.profile", []).path("deletedAt").isNull(),
    postgres: {
      text: '"u"."profile" ->> ? IS NULL',
      values: ["deletedAt"],
    },
    mysql: {
      // JSON_UNQUOTE() alone turns a JSON null into the string 'null'.
      text:
        "IF(JSON_TYPE(JSON_EXTRACT(`u`.`profile`, ?)) = 'NULL', NULL, " +
        "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?))) IS NULL",
      values: ["$.deletedAt", "$.deletedAt"],
    },
    sqlite: {
      text: 'json_extract("u"."profile", ?) IS NULL',
      values: ["$.deletedAt"],
    },
  },
  {
    name: "jsonContains scalar — @> jsonb / JSON_CONTAINS / equality or an array element on SQLite",
    build: () =>
      makeJsonPathExpression("u.profile", []).path("role").contains("admin"),
    postgres: {
      text: '("u"."profile" -> ?)::jsonb @> to_jsonb(?::text)',
      values: ["role", "admin"],
    },
    mysql: {
      text: "JSON_CONTAINS(`u`.`profile`, ?, ?)",
      // MySQL JSON_CONTAINS(target, candidate, path) — candidate is the
      // JSON-stringified value.
      values: ['"admin"', "$.role"],
    },
    sqlite: {
      // SQLite has no containment: a scalar equals the value at the path, or an
      // element of the array there.
      text:
        'CASE json_type("u"."profile", ?) WHEN \'array\' THEN EXISTS ' +
        '(SELECT 1 FROM json_each("u"."profile", ?) AS "element" WHERE "element"."value" = ?) ' +
        'ELSE json_extract("u"."profile", ?) = ? END',
      values: ["$.role", "$.role", "admin", "$.role", "admin"],
    },
  },
  {
    name: "jsonTypeOf — jsonb_typeof / JSON_TYPE / json_type",
    build: () =>
      makeJsonPathExpression("u.profile", []).path("settings").typeOf().eq("object"),
    postgres: {
      text: 'jsonb_typeof(("u"."profile" -> ?)::jsonb) = ?',
      values: ["settings", "object"],
    },
    mysql: {
      text: "CONVERT(JSON_TYPE(JSON_EXTRACT(`u`.`profile`, ?)) USING utf8mb4) COLLATE utf8mb4_general_ci = ?",
      values: ["$.settings", "object"],
    },
    sqlite: {
      text: 'json_type("u"."profile", ?) = ?',
      values: ["$.settings", "object"],
    },
  },
  {
    name: "jsonContains object — supported on PG/MySQL, rejected on SQLite",
    build: () =>
      makeJsonPathExpression("u.profile", [])
        .path("address")
        .contains({ city: "Seoul" }),
    postgres: {
      text: '("u"."profile" -> ?)::jsonb @> ?::jsonb',
      values: ["address", '{"city":"Seoul"}'],
    },
    mysql: {
      text: "JSON_CONTAINS(`u`.`profile`, ?, ?)",
      values: ['{"city":"Seoul"}', "$.address"],
    },
    sqlite: { throws: OrmErrorCode.UNSUPPORTED_DATABASE },
  },
];

const jsonValueCases: GoldenCase[] = [
  {
    name: "ordering against a number — by size, not as text",
    build: () => makeJsonPathExpression("u.profile", []).path("age").gte(18),
    postgres: {
      text:
        'substring("u"."profile" ->> ? from ' +
        "'^(-{0,1}[0-9]+([.][0-9]+){0,1}([eE][-+]{0,1}[0-9]+){0,1})$')::numeric >= ?",
      values: ["age", 18],
    },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) >= ?",
      values: ["$.age", 18],
    },
    sqlite: {
      text: 'json_extract("u"."profile", ?) >= ?',
      values: ["$.age", 18],
    },
  },
  {
    name: "equality with a number — stays a text comparison an index can serve",
    build: () => makeJsonPathExpression("u.profile", []).path("age").eq(18),
    postgres: { text: '"u"."profile" ->> ? = ?', values: ["age", 18] },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) = ?",
      values: ["$.age", 18],
    },
    sqlite: { text: 'json_extract("u"."profile", ?) = ?', values: ["$.age", 18] },
  },
  {
    name: "equality with a boolean",
    build: () => makeJsonPathExpression("u.profile", []).path("active").eq(true),
    postgres: { text: '"u"."profile" ->> ? = ?', values: ["active", true] },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) = ?",
      values: ["$.active", "true"],
    },
    sqlite: { text: 'json_extract("u"."profile", ?) = ?', values: ["$.active", true] },
  },
  {
    name: "a Date — the ISO string JSON stores",
    build: () =>
      makeJsonPathExpression("u.profile", []).path("seen").lt(new Date(Date.UTC(2027, 0, 2))),
    postgres: { text: '"u"."profile" ->> ? < ?', values: ["seen", "2027-01-02T00:00:00.000Z"] },
    mysql: {
      text: "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?)) < ?",
      values: ["$.seen", "2027-01-02T00:00:00.000Z"],
    },
    sqlite: {
      text: 'json_extract("u"."profile", ?) < ?',
      values: ["$.seen", "2027-01-02T00:00:00.000Z"],
    },
  },
  {
    name: "equality with null",
    build: () => makeJsonPathExpression("u.profile", []).path("role").eq(null),
    postgres: { text: '"u"."profile" ->> ? IS NULL', values: ["role"] },
    mysql: {
      text:
        "IF(JSON_TYPE(JSON_EXTRACT(`u`.`profile`, ?)) = 'NULL', NULL, " +
        "JSON_UNQUOTE(JSON_EXTRACT(`u`.`profile`, ?))) IS NULL",
      values: ["$.role", "$.role"],
    },
    sqlite: { text: 'json_extract("u"."profile", ?) IS NULL', values: ["$.role"] },
  },
];

const subqueryCases: GoldenCase[] = [
  {
    name: "EXISTS (subquery) — inner bindings preserved",
    build: () =>
      Expressions.exists(
        fakeSubquery(sql`SELECT "p"."id" FROM "post" WHERE "p"."views" = ${5}`),
      ),
    postgres: {
      text: 'EXISTS (SELECT "p"."id" FROM "post" WHERE "p"."views" = ?)',
      values: [5],
    },
    mysql: {
      text: 'EXISTS (SELECT "p"."id" FROM "post" WHERE "p"."views" = ?)',
      values: [5],
    },
    sqlite: {
      text: 'EXISTS (SELECT "p"."id" FROM "post" WHERE "p"."views" = ?)',
      values: [5],
    },
  },
  {
    name: "NOT EXISTS (subquery)",
    build: () =>
      Expressions.notExists(
        fakeSubquery(sql`SELECT 1 FROM "ban" WHERE "ban"."user_id" = ${42}`),
      ),
    postgres: {
      text: 'NOT EXISTS (SELECT 1 FROM "ban" WHERE "ban"."user_id" = ?)',
      values: [42],
    },
    mysql: {
      text: 'NOT EXISTS (SELECT 1 FROM "ban" WHERE "ban"."user_id" = ?)',
      values: [42],
    },
    sqlite: {
      text: 'NOT EXISTS (SELECT 1 FROM "ban" WHERE "ban"."user_id" = ?)',
      values: [42],
    },
  },
];

runGoldenMatrix("golden-sql / JSON path conditions", jsonCases);
runGoldenMatrix("golden-sql / values of JSON path conditions", jsonValueCases);
runGoldenMatrix("golden-sql / EXISTS subquery conditions", subqueryCases);
