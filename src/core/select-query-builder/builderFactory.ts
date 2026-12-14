import type { EntityManager } from "../EntityManager";
import type { ClazzType } from "../../utils/types";
import type { SelectQueryBuilder } from "../SelectQueryBuilder";

type SelectQueryBuilderClass = new <T>(
  entity: ClazzType<T>,
  alias: string,
  em: EntityManager,
) => SelectQueryBuilder<T, T>;

let builderClass: SelectQueryBuilderClass | undefined;

/**
 * Registers the `SelectQueryBuilder` class. Its module calls this once the
 * class is defined.
 *
 * @internal
 */
export function registerSelectQueryBuilder(cls: SelectQueryBuilderClass): void {
  builderClass = cls;
}

/**
 * A new `SelectQueryBuilder`, for the layers below it that build one (the
 * relation subqueries). Importing the class there would make a module cycle:
 * its module imports theirs.
 *
 * @internal
 */
export function newSelectQueryBuilder<T>(
  entity: ClazzType<T>,
  alias: string,
  em: EntityManager,
): SelectQueryBuilder<T, T> {
  // Registered when the SelectQueryBuilder module loads, which every builder's
  // construction has done by then.
  return new builderClass!<T>(entity, alias, em);
}
