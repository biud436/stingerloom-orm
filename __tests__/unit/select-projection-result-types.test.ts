/**
 * The result type of a SELECT built from `.as("alias")` projections.
 *
 * `select()` with aggregate or aliased expressions used to return a builder
 * typed `any`, and `getRawMany()` was `Record<string, unknown>` whatever the
 * projection, so a mistyped key went unnoticed. Each literal alias is now a
 * key of the row that `getMany()`, `getPartialMany()` and `getRawMany()`
 * return, typed with what the driver returns: nothing is converted.
 *
 * Every check is static: the function holding them is type-checked by
 * ts-jest and never runs.
 */
import { Expressions, qAlias, sql, SelectQueryBuilder } from "../../src";

class Order {
  id!: number;
  status!: string;
  amount!: number;
}

type Equals<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

/** Compiles only when `A` and `B` are the same type. */
function same<A, B>(check: Equals<A, B>): void {
  void check;
}

type RowOf<P> = P extends Promise<Array<infer R>> ? R : never;

export async function staticChecks(qb: () => SelectQueryBuilder<Order>): Promise<void> {
  const o = qAlias(Order, "o");
  const refunded = o.status.eq("refunded");

  // A list of projections: one key per alias, on every terminal.
  const totals = () =>
    qb().select([o.id.count().as("total"), o.amount.sumIf(refunded).as("refunds"), o.status.as("status")]);
  type Totals = { total: number | string; refunds: number | string | null; status: unknown };
  const [row] = await totals().getRawMany();
  same<typeof row, Totals>(true);
  same<RowOf<ReturnType<ReturnType<typeof totals>["getMany"]>>, Totals>(true);
  same<RowOf<ReturnType<ReturnType<typeof totals>["getPartialMany"]>>, Totals>(true);
  // @ts-expect-error a key no projection names
  void row.totl;

  // A single projection, and the value types of each aggregate.
  const [plain] = await qb().getRawMany();
  same<typeof plain, Record<string, unknown>>(true);
  const one = await qb().select(o.amount.avg().as("mean")).getRawOne();
  same<typeof one, { mean: number | string | null } | null>(true);
  const extremes = await qb()
    .select([o.amount.min().as("low"), o.amount.max().as("high"), o.id.countDistinct().as("ids")])
    .getRawMany();
  same<(typeof extremes)[number], { low: unknown; high: unknown; ids: number | string }>(true);

  // filter() keeps the value type and the alias.
  const filtered = await qb().select([o.id.count().filter(refunded).as("n")]).getRawMany();
  same<(typeof filtered)[number], { n: number | string }>(true);

  // Expressions.* aggregates over an expression.
  const viaExpressions = await qb()
    .select([
      Expressions.count().as("all"),
      Expressions.sum(o.amount).as("sum"),
      Expressions.aggregate("AVG", o.amount).as("avg"),
      Expressions.max(o.amount).as("max"),
    ])
    .getRawMany();
  same<
    (typeof viaExpressions)[number],
    { all: number | string; sum: number | string | null; avg: number | string | null; max: unknown }
  >(true);

  // A key the type cannot name lets the row take any other key as unknown.
  const unaliased = await qb().select([o.id.count().as("total"), o.amount.sum()]).getRawMany();
  same<(typeof unaliased)[number], { [x: string]: unknown; total: number | string }>(true);
  const dynamic: string = "label";
  const dynamicRows = await qb().select(o.status.as(dynamic)).getRawMany();
  same<(typeof dynamicRows)[number], { [x: string]: unknown }>(true);

  // addSelect adds its key to the result of an entity query.
  const withTotal = qb().addSelect(o.id.count().as("n"));
  const [entity] = await withTotal.getMany();
  same<typeof entity.n, number | string>(true);
  same<typeof entity.status, string>(true);
  const [raw] = await withTotal.getRawMany();
  same<typeof raw.n, number | string>(true);
  same<typeof raw.anything, unknown>(true);

  // ...and to a SELECT of projections, in each of its forms.
  const [mixed] = await totals()
    .addSelect((e) => e.count("o.id"), "cnt")
    .addSelect((e) => e.col("o.amount").mul(2), "doubled")
    .addSelect((e) => e.max("o.amount").as("top"))
    .addSelect(sql`1`, "one")
    .withCount("items")
    .withCount("items", "itemCount")
    .addSelectSubquery(() => qb().select(["id"]), "firstId")
    .getRawMany();
  same<typeof mixed.total, number | string>(true);
  same<typeof mixed.cnt, number | string>(true);
  same<typeof mixed.doubled, unknown>(true);
  same<typeof mixed.top, unknown>(true);
  same<typeof mixed.one, unknown>(true);
  same<typeof mixed.items_count, number | string>(true);
  same<typeof mixed.itemCount, number | string>(true);
  same<typeof mixed.firstId, unknown>(true);
  // @ts-expect-error still no other key
  void mixed.other;

  // pipe() returns what the transform returns, and clone() keeps the row.
  const piped = await qb()
    .pipe((q) => q.select([o.id.count().as("total")]))
    .clone()
    .getRawMany();
  same<(typeof piped)[number], { total: number | string }>(true);
  const unchanged = qb().pipe((q) => q.where("status", "paid"));
  same<typeof unchanged, SelectQueryBuilder<Order>>(true);

  // A row type given explicitly still wins, and column lists are unchanged.
  const explicit = await totals().getRawMany<{ total: number }>({ coerce: { total: "number" } });
  same<(typeof explicit)[number], { total: number }>(true);
  const picked = await qb().select(["id", "status"]).getMany();
  same<(typeof picked)[number], Pick<Order, "id" | "status">>(true);
}

describe("SELECT projection result types", () => {
  it("are checked when this file compiles", () => {
    expect(typeof staticChecks).toBe("function");
  });
});
