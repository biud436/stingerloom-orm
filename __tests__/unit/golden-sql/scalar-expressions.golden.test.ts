import "reflect-metadata";
import { Expressions } from "../../../src/core/expressions/LogicalCondition";
import { ColumnExpression } from "../../../src/core/SelectQueryBuilder";
import { runGoldenMatrix, type GoldenCase } from "./harness";

/**
 * Golden SQL — scalar expressions: CASE, date arithmetic, CAST, COALESCE/NULLIF.
 *
 * CASE / COALESCE / NULLIF render the same shape on every dialect (only
 * identifier quoting differs); date arithmetic and CAST type names are
 * where the dialect renderers diverge, so those carry the highest
 * regression risk.
 */

const caseCases: GoldenCase[] = [
  {
    name: "mapValues — simple CASE with object-literal branches",
    build: () =>
      Expressions.mapValues(
        new ColumnExpression("u.status"),
        { active: 1, pending: 0 },
        -1,
      ),
    postgres: {
      text: 'CASE "u"."status" WHEN ? THEN ?::integer WHEN ? THEN ?::integer ELSE ?::integer END',
      values: ["active", 1, "pending", 0, -1],
    },
    mysql: {
      text: "CASE `u`.`status` WHEN ? THEN ? WHEN ? THEN ? ELSE ? END",
      values: ["active", 1, "pending", 0, -1],
    },
    sqlite: {
      text: 'CASE "u"."status" WHEN ? THEN ? WHEN ? THEN ? ELSE ? END',
      values: ["active", 1, "pending", 0, -1],
    },
  },
  {
    name: "buckets — searched CASE threshold ladder",
    build: () =>
      Expressions.buckets(
        new ColumnExpression("u.score"),
        [
          [90, "gold"],
          [70, "silver"],
        ],
        "bronze",
      ),
    postgres: {
      text:
        'CASE WHEN "u"."score" >= ? THEN ? WHEN "u"."score" >= ? THEN ? ' +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
    mysql: {
      text:
        "CASE WHEN `u`.`score` >= ? THEN ? WHEN `u`.`score` >= ? THEN ? " +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
    sqlite: {
      text:
        'CASE WHEN "u"."score" >= ? THEN ? WHEN "u"."score" >= ? THEN ? ' +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
  },
  {
    name: "iff — two-branch CASE over an IS NULL condition",
    build: () =>
      Expressions.iff(
        new ColumnExpression("u.deletedAt").isNull(),
        "active",
        "deleted",
      ),
    postgres: {
      text: 'CASE WHEN "u"."deletedAt" IS NULL THEN ? ELSE ? END',
      values: ["active", "deleted"],
    },
    mysql: {
      text: "CASE WHEN `u`.`deletedAt` IS NULL THEN ? ELSE ? END",
      values: ["active", "deleted"],
    },
    sqlite: {
      text: 'CASE WHEN "u"."deletedAt" IS NULL THEN ? ELSE ? END',
      values: ["active", "deleted"],
    },
  },
  {
    name: "caseBuilder — searched CASE with .when().then().otherwise().end()",
    build: () =>
      Expressions.caseBuilder()
        .when(new ColumnExpression("u.score").gte(90))
        .then("gold")
        .when(new ColumnExpression("u.score").gte(70))
        .then("silver")
        .otherwise("bronze")
        .end(),
    postgres: {
      text:
        'CASE WHEN "u"."score" >= ? THEN ? WHEN "u"."score" >= ? THEN ? ' +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
    mysql: {
      text:
        "CASE WHEN `u`.`score` >= ? THEN ? WHEN `u`.`score` >= ? THEN ? " +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
    sqlite: {
      text:
        'CASE WHEN "u"."score" >= ? THEN ? WHEN "u"."score" >= ? THEN ? ' +
        "ELSE ? END",
      values: [90, "gold", 70, "silver", "bronze"],
    },
  },
  {
    name: "caseBuilder — searched CASE without ELSE branch",
    build: () =>
      Expressions.caseBuilder()
        .when(new ColumnExpression("u.role").eq("admin"))
        .then(1)
        .end(),
    postgres: {
      text: 'CASE WHEN "u"."role" = ? THEN ?::integer END',
      values: ["admin", 1],
    },
    mysql: {
      text: "CASE WHEN `u`.`role` = ? THEN ? END",
      values: ["admin", 1],
    },
    sqlite: {
      text: 'CASE WHEN "u"."role" = ? THEN ? END',
      values: ["admin", 1],
    },
  },
  {
    name: "cases(subject) — simple CASE with subject + value branches",
    build: () =>
      Expressions.cases(new ColumnExpression("u.status"))
        .when("active", 1)
        .when("pending", 0)
        .otherwise(-1)
        .end(),
    postgres: {
      text: 'CASE "u"."status" WHEN ? THEN ?::integer WHEN ? THEN ?::integer ELSE ?::integer END',
      values: ["active", 1, "pending", 0, -1],
    },
    mysql: {
      text: "CASE `u`.`status` WHEN ? THEN ? WHEN ? THEN ? ELSE ? END",
      values: ["active", 1, "pending", 0, -1],
    },
    sqlite: {
      text: 'CASE "u"."status" WHEN ? THEN ? WHEN ? THEN ? ELSE ? END',
      values: ["active", 1, "pending", 0, -1],
    },
  },
];

/** SQLite: three months back, and back again to the last day of a shorter month. */
const threeMonthsBack =
  `"i"."createdAt", ?, '-' || MAX(0, strftime('%d', "i"."createdAt") - ` +
  `strftime('%d', "i"."createdAt", 'start of month', ?, '-1 day')) || ' days'`;

const dateCases: GoldenCase[] = [
  {
    name: "dateDiff(second) — epoch / TIMESTAMPDIFF / julianday divergence",
    build: () =>
      Expressions.dateDiff(
        new ColumnExpression("i.completedAt"),
        new ColumnExpression("i.createdAt"),
        "second",
      ),
    postgres: {
      text:
        'CAST(TRUNC(EXTRACT(EPOCH FROM ("i"."completedAt" - "i"."createdAt")) ' +
        "/ 1) AS INTEGER)",
      values: [],
    },
    mysql: {
      text: "TIMESTAMPDIFF(SECOND, `i`.`createdAt`, `i`.`completedAt`)",
      values: [],
    },
    sqlite: {
      text:
        '(CAST(ROUND((julianday("i"."completedAt") - julianday("i"."createdAt")) ' +
        "* 86400000) AS INTEGER) / 1000)",
      values: [],
    },
  },
  {
    name: "dateDiff(year) — calendar-aware on every dialect",
    build: () =>
      Expressions.dateDiff(
        new ColumnExpression("i.completedAt"),
        new ColumnExpression("i.createdAt"),
        "year",
      ),
    postgres: {
      text:
        'CAST(EXTRACT(YEAR FROM age("i"."completedAt", "i"."createdAt")) ' +
        "AS INTEGER)",
      values: [],
    },
    mysql: {
      text: "TIMESTAMPDIFF(YEAR, `i`.`createdAt`, `i`.`completedAt`)",
      values: [],
    },
    sqlite: {
      text:
        `(((strftime('%Y', "i"."completedAt") * 12 + strftime('%m', "i"."completedAt"))` +
        ` - (strftime('%Y', "i"."createdAt") * 12 + strftime('%m', "i"."createdAt"))` +
        ` - (julianday("i"."completedAt") >= julianday("i"."createdAt")` +
        ` AND strftime('%d %H:%M:%f', "i"."completedAt") < strftime('%d %H:%M:%f', "i"."createdAt"))` +
        ` + (NOT (julianday("i"."completedAt") >= julianday("i"."createdAt"))` +
        ` AND strftime('%d %H:%M:%f', "i"."completedAt") > strftime('%d %H:%M:%f', "i"."createdAt"))) / 12)`,
      values: [],
    },
  },
  {
    name: "dateTrunc(month)",
    build: () =>
      Expressions.dateTrunc(new ColumnExpression("i.completedAt"), "month"),
    postgres: {
      text: 'date_trunc(?, "i"."completedAt")',
      values: ["month"],
    },
    mysql: {
      text: "DATE_FORMAT(`i`.`completedAt`, '%Y-%m-01')",
      values: [],
    },
    sqlite: {
      text: `date("i"."completedAt", 'start of month')`,
      values: [],
    },
  },
  {
    name: "dateTrunc(week) — ISO-Monday alignment on every dialect",
    build: () =>
      Expressions.dateTrunc(new ColumnExpression("i.completedAt"), "week"),
    postgres: {
      text: 'date_trunc(?, "i"."completedAt")',
      values: ["week"],
    },
    mysql: {
      text:
        "DATE(DATE_SUB(`i`.`completedAt`, " +
        "INTERVAL WEEKDAY(`i`.`completedAt`) DAY))",
      values: [],
    },
    sqlite: {
      text:
        `date("i"."completedAt", '-' || ` +
        `((CAST(strftime('%w', "i"."completedAt") AS INTEGER) + 6) % 7) ` +
        `|| ' days')`,
      values: [],
    },
  },
  {
    name: "addDays(7) — INTERVAL / DATE_ADD / modifier divergence",
    build: () => new ColumnExpression("i.createdAt").addDays(7),
    postgres: {
      text: `("i"."createdAt" + (? * INTERVAL '1 day'))`,
      values: [7],
    },
    mysql: {
      text: "DATE_ADD(`i`.`createdAt`, INTERVAL ? DAY)",
      values: [7],
    },
    sqlite: {
      text:
        `CASE LENGTH("i"."createdAt") WHEN 10 THEN date("i"."createdAt", ?) ` +
        `WHEN 24 THEN strftime('%Y-%m-%dT%H:%M:%fZ', "i"."createdAt", ?) ` +
        `ELSE datetime("i"."createdAt", ?) END`,
      values: ["+7 days", "+7 days", "+7 days"],
    },
  },
  {
    name: "addMonths(-3) — negative interval handled symmetrically",
    build: () => new ColumnExpression("i.createdAt").addMonths(-3),
    postgres: {
      text: `("i"."createdAt" + (? * INTERVAL '1 month'))`,
      values: [-3],
    },
    mysql: {
      text: "DATE_ADD(`i`.`createdAt`, INTERVAL ? MONTH)",
      values: [-3],
    },
    sqlite: {
      text:
        `CASE LENGTH("i"."createdAt") WHEN 10 THEN date(${threeMonthsBack}) ` +
        `WHEN 24 THEN strftime('%Y-%m-%dT%H:%M:%fZ', ${threeMonthsBack}) ` +
        `ELSE datetime(${threeMonthsBack}) END`,
      values: ["-3 months", "-2 months", "-3 months", "-2 months", "-3 months", "-2 months"],
    },
  },
  {
    name: "random() — RANDOM / RAND / RANDOM divergence",
    build: () => Expressions.random(),
    postgres: { text: "RANDOM()", values: [] },
    mysql: { text: "RAND()", values: [] },
    sqlite: { text: "RANDOM()", values: [] },
  },
];

const castAndNullishCases: GoldenCase[] = [
  {
    name: "COALESCE(a, b, literal)",
    build: () =>
      Expressions.coalesce(
        new ColumnExpression("u.nickname"),
        new ColumnExpression("u.name"),
        "anonymous",
      ),
    postgres: {
      text: 'COALESCE("u"."nickname", "u"."name", ?)',
      values: ["anonymous"],
    },
    mysql: {
      text: "COALESCE(`u`.`nickname`, `u`.`name`, ?)",
      values: ["anonymous"],
    },
    sqlite: {
      text: 'COALESCE("u"."nickname", "u"."name", ?)',
      values: ["anonymous"],
    },
  },
  {
    name: "NULLIF(column, literal)",
    build: () => Expressions.nullif(new ColumnExpression("u.email"), ""),
    postgres: { text: 'NULLIF("u"."email", ?)', values: [""] },
    mysql: { text: "NULLIF(`u`.`email`, ?)", values: [""] },
    sqlite: { text: 'NULLIF("u"."email", ?)', values: [""] },
  },
  {
    name: "CAST(... AS <int>) — INTEGER / SIGNED / INTEGER",
    build: () => Expressions.nullif(new ColumnExpression("u.email"), "").intValue(),
    postgres: {
      text: 'CAST(NULLIF("u"."email", ?) AS INTEGER)',
      values: [""],
    },
    mysql: {
      text: "CAST(NULLIF(`u`.`email`, ?) AS SIGNED)",
      values: [""],
    },
    sqlite: {
      text: 'CAST(NULLIF("u"."email", ?) AS INTEGER)',
      values: [""],
    },
  },
  {
    name: "CAST(... AS <string>) — TEXT / CHAR / TEXT",
    build: () =>
      Expressions.coalesce(
        new ColumnExpression("u.nickname"),
        new ColumnExpression("u.name"),
        "anonymous",
      ).stringValue(),
    postgres: {
      text: 'CAST(COALESCE("u"."nickname", "u"."name", ?) AS TEXT)',
      values: ["anonymous"],
    },
    mysql: {
      text: "CAST(COALESCE(`u`.`nickname`, `u`.`name`, ?) AS CHAR)",
      values: ["anonymous"],
    },
    sqlite: {
      text: 'CAST(COALESCE("u"."nickname", "u"."name", ?) AS TEXT)',
      values: ["anonymous"],
    },
  },
  {
    name: "CAST(... AS <long>) — BIGINT / SIGNED / INTEGER",
    build: () => new ColumnExpression("u.score").longValue(),
    postgres: {
      text: 'CAST("u"."score" AS BIGINT)',
      values: [],
    },
    mysql: {
      text: "CAST(`u`.`score` AS SIGNED)",
      values: [],
    },
    sqlite: {
      text: 'CAST("u"."score" AS INTEGER)',
      values: [],
    },
  },
  {
    name: "CAST(... AS <float>) — DOUBLE PRECISION / + 0E0 / REAL",
    build: () => new ColumnExpression("u.score").floatValue(),
    postgres: {
      text: 'CAST("u"."score" AS DOUBLE PRECISION)',
      values: [],
    },
    mysql: {
      text: "(`u`.`score` + 0E0)",
      values: [],
    },
    sqlite: {
      text: 'CAST("u"."score" AS REAL)',
      values: [],
    },
  },
  {
    name: "CAST(... AS <boolean>) — BOOLEAN / UNSIGNED / INTEGER",
    build: () => new ColumnExpression("u.score").booleanValue(),
    postgres: {
      text: 'CAST("u"."score" AS BOOLEAN)',
      values: [],
    },
    mysql: {
      text: "CAST(`u`.`score` AS UNSIGNED)",
      values: [],
    },
    sqlite: {
      text: 'CAST("u"."score" AS INTEGER)',
      values: [],
    },
  },
  {
    name: "CAST(... AS <bigint>) — BIGINT / SIGNED / INTEGER (alias of long)",
    build: () => new ColumnExpression("u.balance").bigintValue(),
    postgres: {
      text: 'CAST("u"."balance" AS BIGINT)',
      values: [],
    },
    mysql: {
      text: "CAST(`u`.`balance` AS SIGNED)",
      values: [],
    },
    sqlite: {
      text: 'CAST("u"."balance" AS INTEGER)',
      values: [],
    },
  },
];

/**
 * Row-wise GREATEST / LEAST. Unlike COALESCE these do *not* render the
 * same shape everywhere — SQLite spells them `MAX(a, b)` / `MIN(a, b)`,
 * the multi-argument scalar functions rather than the aggregates — so the
 * dialect split is the whole point of pinning them.
 */
const comparisonCases: GoldenCase[] = [
  {
    name: "greatest — two column references",
    build: () =>
      Expressions.greatest(
        new ColumnExpression("o.listPrice"),
        new ColumnExpression("o.promoPrice"),
      ),
    postgres: {
      text: 'GREATEST("o"."listPrice", "o"."promoPrice")',
      values: [],
    },
    mysql: {
      text: "GREATEST(`o`.`listPrice`, `o`.`promoPrice`)",
      values: [],
    },
    sqlite: {
      text: 'MAX("o"."listPrice", "o"."promoPrice")',
      values: [],
    },
  },
  {
    name: "least — column reference and a bound literal",
    build: () => Expressions.least(new ColumnExpression("o.listPrice"), 100),
    postgres: { text: 'LEAST("o"."listPrice", ?)', values: [100] },
    mysql: { text: "LEAST(`o`.`listPrice`, ?)", values: [100] },
    sqlite: { text: 'MIN("o"."listPrice", ?)', values: [100] },
  },
  {
    name: "greatest — three arguments",
    build: () =>
      Expressions.greatest(
        new ColumnExpression("o.a"),
        new ColumnExpression("o.b"),
        new ColumnExpression("o.c"),
      ),
    postgres: { text: 'GREATEST("o"."a", "o"."b", "o"."c")', values: [] },
    mysql: { text: "GREATEST(`o`.`a`, `o`.`b`, `o`.`c`)", values: [] },
    sqlite: { text: 'MAX("o"."a", "o"."b", "o"."c")', values: [] },
  },
  {
    name: "greatest — chained form off a column expression",
    build: () =>
      new ColumnExpression("o.listPrice").greatest(
        new ColumnExpression("o.floorPrice"),
      ),
    postgres: {
      text: 'GREATEST("o"."listPrice", "o"."floorPrice")',
      values: [],
    },
    mysql: {
      text: "GREATEST(`o`.`listPrice`, `o`.`floorPrice`)",
      values: [],
    },
    sqlite: {
      text: 'MAX("o"."listPrice", "o"."floorPrice")',
      values: [],
    },
  },
  {
    name: "greatest — nested COALESCE keeps NULL handling portable",
    build: () =>
      Expressions.greatest(
        Expressions.coalesce(new ColumnExpression("o.promoPrice"), 0),
        new ColumnExpression("o.floorPrice"),
      ),
    postgres: {
      text: 'GREATEST(COALESCE("o"."promoPrice", ?), "o"."floorPrice")',
      values: [0],
    },
    mysql: {
      text: "GREATEST(COALESCE(`o`.`promoPrice`, ?), `o`.`floorPrice`)",
      values: [0],
    },
    sqlite: {
      text: 'MAX(COALESCE("o"."promoPrice", ?), "o"."floorPrice")',
      values: [0],
    },
  },
  {
    name: "least — arithmetic composes on the result",
    build: () =>
      Expressions.least(
        new ColumnExpression("o.a"),
        new ColumnExpression("o.b"),
      ).mul(2),
    postgres: { text: '(LEAST("o"."a", "o"."b") * ?)', values: [2] },
    mysql: { text: "(LEAST(`o`.`a`, `o`.`b`) * ?)", values: [2] },
    sqlite: { text: '(MIN("o"."a", "o"."b") * ?)', values: [2] },
  },
];

runGoldenMatrix("golden-sql / CASE expressions", caseCases);
runGoldenMatrix("golden-sql / date arithmetic expressions", dateCases);
runGoldenMatrix("golden-sql / CAST + COALESCE/NULLIF expressions", castAndNullishCases);
runGoldenMatrix("golden-sql / GREATEST / LEAST expressions", comparisonCases);
