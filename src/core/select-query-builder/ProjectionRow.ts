/**
 * Type-level row shapes for SELECT projections built with `.as("alias")`.
 *
 * @internal Not re-exported from the package: these name the result types of
 * `select()` / `addSelect()` and are reached through those signatures.
 */

/** Flattens an intersection into one object type for readable hovers. */
type Simplify<X> = { [K in keyof X]: X[K] } & {};

/** The alias of a projection when it is a string literal, else `never`. */
type LiteralAlias<E> = E extends { readonly alias: infer A }
  ? A extends string
    ? string extends A
      ? never
      : A
    : never
  : never;

/** The value type a projection carries, `unknown` when it carries none. */
export type ProjectionValue<E> = E extends { readonly __value?: infer V }
  ? V
  : unknown;

/**
 * Whether any projection has a result key the type cannot name: no alias
 * (an aggregate keyed by its default alias, such as `agg_count_id`) or an
 * alias that is a `string` rather than a literal.
 */
type HasUnnamedKey<E> =
  true extends (
    E extends { readonly alias: infer A }
      ? A extends string
        ? string extends A
          ? true
          : false
        : true
      : true
  )
    ? true
    : false;

/**
 * The row a list of projections produces: one key per literal alias, typed
 * with the value the projection carries. When a key cannot be named, the row
 * also accepts any other key as `unknown`.
 *
 * @example
 * ```ts
 * // select([o.id.count().as("total"), o.amount.sum().as("refunds")])
 * // ProjectionRow<…> = { total: number | string; refunds: number | string | null }
 * ```
 */
export type ProjectionRow<E> = Simplify<
  { [X in E as LiteralAlias<X>]: ProjectionValue<X> } & (HasUnnamedKey<E> extends true
    ? Record<string, unknown>
    : unknown)
>;

/** A row with a single key `N` holding `V`. */
export type NamedColumn<N extends string, V> = Simplify<{ [K in N]: V }>;

/**
 * The column `addSelect((e) => expr, alias?)` adds. An aliased expression
 * keeps its own alias. Otherwise `alias` names the key, and an aggregate
 * without one is keyed by its own alias or default.
 */
export type BuilderRow<R, N extends string> = R extends {
  readonly __isAliasedExpression: true;
}
  ? ProjectionRow<R>
  : [N] extends [never]
    ? R extends { readonly __isAggregateExpression: true }
      ? ProjectionRow<R>
      : unknown
    : NamedColumn<N, ProjectionValue<R>>;
