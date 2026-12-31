/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../utils";
import type { InheritanceResolver } from "./InheritanceResolver";
import type { RelationMetadataResolver } from "./RelationMetadataResolver";
import { joinedSubclassRow, type RowClassifier } from "./ResultTransformer";
import { singleTableRowShape } from "./SingleTableRows";
import { joinedRootKeys, joinedSubclassPrefixes } from "./JoinedChildSource";
import { tpcDiscriminatorColumn, tpcSiblingPruner } from "./TpcUnionSource";

/**
 * How a row of `entity` is built when `entity` is the root of a
 * SINGLE_TABLE or JOINED hierarchy with subclasses: as the subclass its
 * discriminator names, holding that class's columns only — the instance a
 * read of the root builds. Undefined for any other entity, whose rows are
 * built as itself.
 *
 * A JOINED row carries each subclass's own columns as
 * `<childTable>_<column>` (see buildJoinedRootSelect). A TABLE_PER_CLASS
 * root is not covered: a key that points at it names a row of the root's
 * own table. {@link unionRowClassifier} is the one for its UNION ALL.
 */
export function polymorphicRowClassifier(
  ctx: { inheritanceResolver: InheritanceResolver; resolver: RelationMetadataResolver },
  entity: ClazzType<any>,
): RowClassifier | undefined {
  const { inheritanceResolver } = ctx;
  const strategy = inheritanceResolver.getStrategy(entity);
  if (strategy !== "SINGLE_TABLE" && strategy !== "JOINED") return undefined;
  if (!inheritanceResolver.isPolymorphicQuery(entity)) return undefined;
  const discriminatorMap = inheritanceResolver.buildDiscriminatorMap(entity);
  const discriminatorColumn = inheritanceResolver.getDiscriminatorColumn(entity)?.name;
  if (discriminatorMap.size === 0 || !discriminatorColumn) return undefined;

  const classOf = (value: unknown): ClazzType<any> =>
    (value != null ? discriminatorMap.get(String(value)) : undefined) ?? entity;

  if (strategy === "SINGLE_TABLE") {
    const shape = singleTableRowShape(ctx, entity);
    return (row) => {
      const entityClass = classOf(row[discriminatorColumn]);
      return { entityClass, row: shape ? shape(entityClass, row) : row };
    };
  }

  const prefixes = joinedSubclassPrefixes(ctx, entity);
  const allPrefixes = new Set(prefixes.values());
  const rootKeys = joinedRootKeys({ ...ctx, wrap: (name) => name }, entity);
  return (row) => {
    const value = row[discriminatorColumn];
    const prefix = value != null ? prefixes.get(String(value)) : undefined;
    return {
      entityClass: classOf(value),
      row: joinedSubclassRow(row, discriminatorColumn, prefix, allPrefixes, (key) => rootKeys.has(key)),
    };
  };
}

/**
 * How a row of the UNION ALL of the TABLE_PER_CLASS root `root` is built: as
 * the class of the table it comes from, without the columns only the other
 * tables hold.
 */
export function unionRowClassifier(
  ctx: { inheritanceResolver: InheritanceResolver; resolver: RelationMetadataResolver },
  root: ClazzType<any>,
): RowClassifier {
  const discriminatorMap = ctx.inheritanceResolver.buildDiscriminatorMap(root);
  const discriminatorColumn = tpcDiscriminatorColumn(ctx.inheritanceResolver, root);
  const prune = tpcSiblingPruner(ctx, root, discriminatorColumn);
  return (row) => ({
    entityClass: discriminatorMap.get(String(row[discriminatorColumn])) ?? root,
    row: prune ? prune(row) : row,
  });
}
