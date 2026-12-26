/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { Sql, raw, join } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";
import type { EntityManager } from "../EntityManager";
import type { ClazzType } from "../../utils/types";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import {
  buildJoinedChildSelect,
  buildJoinedRootSelect,
  isJoinedChild,
  isJoinedPolymorphicRoot,
  joinedSubclassColumns,
} from "../JoinedChildSource";
import {
  buildTpcUnionSource,
  hierarchyRowColumns,
  isTpcPolymorphicRoot,
  tpcDiscriminatorColumn,
  type TpcSourceContext,
} from "../TpcUnionSource";
import type { ColumnMetadata } from "../../scanner/ColumnScanner";
import { isCompositeJoin, referencedColumnIn, type RelationMetadataResolver } from "../RelationMetadataResolver";
import { InvalidQueryError } from "../../errors";
import type { EntityScannerMetadata } from "../../scanner";
import { JoinOnBuilder } from "../query-builder/join/JoinOnBuilder";
import type { SelectQueryBuilder } from "../SelectQueryBuilder";
import {
  SelectQueryBuilderCore,
  emInternals,
  internalState,
  subtypePredicate,
} from "./SelectQueryBuilderCore";
import { newSelectQueryBuilder } from "./builderFactory";

/**
 * The column a relation joins on. `joinColumn` is a database name, and is
 * taken as one before anything else: another column's property may have the
 * same name.
 */
function joinColumnIn(
  propertyToColumn: ReadonlyMap<string, string>,
  rel: { columnName: string; joinColumn?: string },
): string {
  const { joinColumn } = rel;
  if (!joinColumn) return propertyToColumn.get(`${rel.columnName}Id`) ?? `${rel.columnName}_id`;
  for (const column of propertyToColumn.values()) {
    if (column === joinColumn) return joinColumn;
  }
  return propertyToColumn.get(joinColumn) ?? joinColumn;
}

/**
 * The resolvers and identifier wrappers a hierarchy's derived table is built
 * with — undefined on an EntityManager double that lacks them (query-builder
 * unit tests).
 *
 * @internal
 */
export function joinedSourceContext(em: EntityManager): TpcSourceContext | undefined {
  const inheritanceResolver = emInternals(em)._ctx?.getInheritanceResolver?.();
  const resolver = emInternals(em).resolver;
  if (!inheritanceResolver || !resolver) return undefined;
  return {
    inheritanceResolver,
    resolver,
    wrap: (n) => em.wrap(n),
    wrapTable: (n) => em.wrapTable(n),
    typedNullPadding: emInternals(em)._ctx?.isPostgres?.() ?? false,
  };
}

/**
 * The columns a read of `entity` selects: the mapped ones, and with them the
 * `@ComputedColumn`s, which no property map lists.
 *
 * @internal
 */
export function readColumns(
  em: EntityManager,
  entity: ClazzType<any> | undefined,
  metadata: EntityScannerMetadata | null | undefined,
  propToCol: ReadonlyMap<string, string>,
): string[] {
  const columns = new Set(propToCol.values());
  if (entity && metadata) {
    for (const name of emInternals(em)._ctx?.getReadColumnNames?.(entity, metadata) ?? []) columns.add(name);
  }
  return [...columns];
}

/**
 * The JOINs of `SelectQueryBuilder`: string, entity and relation joins, the
 * columns an `*AndSelect` join adds, and the correlated subqueries of
 * `whereHas()` / `withCount()`.
 *
 * @internal
 */
export abstract class SelectQueryBuilderRelationJoins<T> extends SelectQueryBuilderCore<T> {
  protected addJoin(
    type: "LEFT" | "INNER" | "RIGHT",
    table: string,
    alias: string,
    condition: Sql | string,
  ): this {
    const cond =
      typeof condition === "string" ? sql`${raw(condition)}` : condition;
    this.joinClauses.push({ type, table, alias, condition: cond });
    return this;
  }

  protected addEntityJoin<U>(
    type: "LEFT" | "INNER" | "RIGHT",
    entity: ClazzType<U>,
    alias: string,
    onBuilder: (join: JoinOnBuilder) => JoinOnBuilder,
    andSelect = false,
  ): this {
    const resolver = emInternals(this.em).resolver;
    if (!resolver) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `EntityManager not connected. Cannot resolve entity metadata for ${entity.name}.`,
      );
    }
    const metadata = resolver.resolveEntityMetadata(entity);
    if (!metadata) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Entity metadata not found for ${entity.name}. Did you register the entity?`,
      );
    }

    let spansUnion = this.markUnionAlias(alias, entity);
    let propToCol = this.joinedPropertyToColumn(alias, metadata);
    const register = () =>
      this.aliasRegistry.set(alias, {
        entity,
        tableName: metadata.name,
        propertyToColumnMap: propToCol,
      });
    register();

    const builder = new JoinOnBuilder(internalState(this).columnResolver);
    onBuilder(builder);
    const condition = builder.build();
    const key = metadata.columns
      .filter((column: ColumnMetadata) => column.options?.primary)
      .map((column: ColumnMetadata) => `${this.em.wrap(alias)}.${this.em.wrap(column.name)}`);
    // Rows of a table joined by name have no known key, so a join from one
    // keeps its own key in a page's order: nothing else tells its rows apart.
    const isKnown = (other: string) => this.aliasRegistry.has(other);
    // A key names a row of the root's own table, as the join column of a
    // relation does: another table's row with that key is a different one.
    if (spansUnion && builder.fixes(key, () => true)) {
      internalState(this).unionAliases.delete(alias);
      spansUnion = false;
      propToCol = this.joinedPropertyToColumn(alias, metadata);
      register();
    }
    if (type !== "RIGHT" && builder.fixes(key, isKnown)) internalState(this).toOneAliases.add(alias);

    this.joinClauses.push({
      type,
      table: metadata.name,
      alias,
      condition,
      joinedEntity: entity,
      source: this.hierarchyJoinSource(entity, andSelect, spansUnion),
    });

    if (andSelect) {
      // Plain entity join: try to match the joined entity to a relation on
      // the root so getMany()/getOne() can nest it; null when unmatched.
      const relInfo = this.resolveRelationToEntity(this.entity, entity);
      this.appendJoinedColumnsToSelect(alias, propToCol, {
        sourceAlias: this.alias,
        property: relInfo?.property ?? null,
        kind: relInfo?.kind ?? "many-to-one",
        entity,
      });
    }

    return this;
  }

  /**
   * #370: find the relation property on `sourceEntity` whose target is
   * `joinedEntity`. Used by entity-based *AndSelect joins (which carry no
   * relation property of their own) to locate the nesting target.
   */
  protected resolveRelationToEntity(
    sourceEntity: ClazzType<any>,
    joinedEntity: ClazzType<any>,
  ): {
    property: string;
    kind: "many-to-one" | "one-to-one" | "one-to-many";
  } | null {
    const resolver = emInternals(this.em).resolver;
    if (!resolver) return null;

    const m2o = resolver
      .resolveManyToOneMetadata(sourceEntity)
      .find((r: any) => r.getMappingEntity?.() === joinedEntity);
    if (m2o) return { property: (m2o as any).columnName, kind: "many-to-one" };

    const o2o = resolver
      .resolveOneToOneMetadata(sourceEntity)
      .find(
        (r: any) =>
          (r.getRelatedEntity ?? r.getMappingEntity)?.() === joinedEntity,
      );
    if (o2o) return { property: (o2o as any).propertyKey, kind: "one-to-one" };

    const o2m = resolver
      .resolveOneToManyMetadata(sourceEntity)
      .find((r: any) => r.getRelatedEntity?.() === joinedEntity);
    if (o2m) return { property: (o2m as any).propertyKey, kind: "one-to-many" };

    return null;
  }

  /**
   * Append all columns from a joined entity to the SELECT clause.
   * Used by *AndSelect methods.
   *
   * #370: every joined column is aliased as `alias_column`
   * (`` `u`.`id` AS `u_id` ``) so joined values can never clobber
   * same-named root columns when the driver objectifies rows. When a
   * `selection` descriptor is supplied, the columns also hydrate into the
   * relation property on getMany()/getOne() entity results.
   */
  protected appendJoinedColumnsToSelect(
    alias: string,
    propToCol: Map<string, string>,
    selection?: {
      sourceAlias: string;
      property: string | null;
      kind: "many-to-one" | "one-to-one" | "one-to-many";
      entity: ClazzType<any>;
    },
  ): void {
    const cols = this.joinedColumns(alias, propToCol, selection?.entity).map(
      (dbCol) => `${this.em.wrap(alias)}.${this.em.wrap(dbCol)} AS ${this.em.wrap(`${alias}_${dbCol}`)}`,
    );
    if (cols.length === 0) return;

    if (this.selectColumns === "*") {
      // Expand main entity's * to explicit columns, then append joined
      this.selectColumns = [...this.expandRootSelectColumns(), ...cols];
    } else {
      (this.selectColumns as string[]).push(...cols);
    }

    if (selection) {
      this.joinedSelections.push({ alias, ...selection });
      internalState(this).selectedJoins.add(alias);
    }
  }

  /** The columns an `*AndSelect` join reads of `entity`, as its source names them. */
  private joinedColumns(
    alias: string,
    propToCol: ReadonlyMap<string, string>,
    entity: ClazzType<any> | undefined,
  ): string[] {
    const hierarchy = joinedSourceContext(this.em);
    if (entity && hierarchy && internalState(this).unionAliases.has(alias)) {
      const columns = new Set(hierarchyRowColumns(hierarchy, entity));
      return [...columns.add(tpcDiscriminatorColumn(hierarchy.inheritanceResolver, entity))];
    }
    const metadata = entity && emInternals(this.em).resolver?.resolveEntityMetadata?.(entity);
    const columns = readColumns(this.em, entity, metadata, propToCol);
    // The root of a JOINED hierarchy is joined with every subclass table
    // (see hierarchyJoinSource): each subclass's own columns ride along so
    // the row can be built as its subclass.
    if (entity && hierarchy && isJoinedPolymorphicRoot(hierarchy.inheritanceResolver, entity)) {
      columns.push(...joinedSubclassColumns(hierarchy, entity).map((column) => column.alias));
    }
    return columns;
  }

  /**
   * #370: expand the root `alias.*` into explicit `alias_col`-aliased
   * columns so root and joined columns can never collide in the row object
   * (e.g. a root FK `user_id` vs. a joined `` `user`.`id` AS `user_id` ``).
   * An STI / TPC polymorphic root expands to the hierarchy's columns, a
   * JOINED child to those of both its tables, and a JOINED root to its own
   * with each subclass's under `<alias>_<childTable>_<column>`.
   */
  private expandRootSelectColumns(): string[] {
    const star = [`${this.em.wrap(this.alias)}.*`];
    const { polymorphicRootColumns, joinedChildColumns, databaseColumn } = internalState(this);
    if (polymorphicRootColumns) {
      this.rootSelectExpanded = true;
      return polymorphicRootColumns.map(
        (dbCol) =>
          `${this.em.wrap(this.alias)}.${this.em.wrap(dbCol)} AS ${this.em.wrap(`${this.alias}_${dbCol}`)}`,
      );
    }
    if (joinedChildColumns) {
      this.rootSelectExpanded = true;
      return joinedChildColumns.map(
        (name) => `${databaseColumn(this.alias, name)} AS ${this.em.wrap(`${this.alias}_${name}`)}`,
      );
    }
    const hierarchy = this.tptPolymorphicSelectColumns ? joinedSourceContext(this.em) : undefined;
    if (!hierarchy && (this.isPolymorphicQuery || this.tpcFromSql)) return star;
    const resolver = emInternals(this.em).resolver;
    const rootMeta = resolver?.resolveEntityMetadata?.(this.entity);
    if (!rootMeta) return star;

    const cols = readColumns(
      this.em,
      this.entity,
      rootMeta,
      this.buildPropertyToColumnMapFromMetadata(rootMeta),
    ).map((dbCol) => `${this.em.wrap(this.alias)}.${this.em.wrap(dbCol)} AS ${this.em.wrap(`${this.alias}_${dbCol}`)}`);
    if (cols.length === 0) return star;
    if (hierarchy) {
      for (const { table, column, alias } of joinedSubclassColumns(hierarchy, this.entity)) {
        cols.push(
          `${this.em.wrap(table)}.${this.em.wrap(column)} AS ${this.em.wrap(`${this.alias}_${alias}`)}`,
        );
      }
    }
    this.rootSelectExpanded = true;
    return cols;
  }

  protected addRelationJoin(
    type: "LEFT" | "INNER" | "RIGHT",
    propertyName: string,
    alias: string,
    andSelect = false,
  ): this {
    const resolver = emInternals(this.em).resolver;
    if (!resolver) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `EntityManager not connected. Cannot resolve relation metadata.`,
      );
    }

    // Check source entity — may be a joined entity if propertyName is "alias.property"
    let sourceAlias = this.alias;
    let sourceEntity = this.entity as ClazzType<any>;
    let relationProp = propertyName;

    const dotIndex = propertyName.indexOf(".");
    if (dotIndex > 0) {
      sourceAlias = propertyName.substring(0, dotIndex);
      relationProp = propertyName.substring(dotIndex + 1);
      const entry = this.aliasRegistry.get(sourceAlias);
      if (entry) {
        sourceEntity = entry.entity;
      }
    }

    // Try ManyToOne
    const manyToOnes = resolver.resolveManyToOneMetadata(sourceEntity);
    const m2oRel = manyToOnes.find((r) => r.columnName === relationProp);
    if (m2oRel) {
      return this.addRelationJoinFromManyToOne(type, m2oRel, alias, sourceAlias, resolver, andSelect);
    }

    // Try OneToMany
    const oneToManys = resolver.resolveOneToManyMetadata(sourceEntity);
    const o2mRel = oneToManys.find((r) => r.propertyKey === relationProp);
    if (o2mRel) {
      return this.addRelationJoinFromOneToMany(type, o2mRel, alias, sourceAlias, sourceEntity, resolver, andSelect);
    }

    // Try OneToOne
    const oneToOnes = resolver.resolveOneToOneMetadata(sourceEntity);
    const o2oRel = oneToOnes.find((r) => r.propertyKey === relationProp);
    if (o2oRel) {
      return this.addRelationJoinFromOneToOne(type, o2oRel, alias, sourceAlias, resolver, andSelect);
    }

    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `No relation found for property "${relationProp}" on entity ${sourceEntity.name}. ` +
        `Available ManyToOne: [${manyToOnes.map((r) => r.columnName).join(", ")}], ` +
        `OneToMany: [${oneToManys.map((r) => r.propertyKey).join(", ")}], ` +
        `OneToOne: [${oneToOnes.map((r) => r.propertyKey).join(", ")}].`,
    );
  }

  protected addRelationJoinFromManyToOne(
    type: "LEFT" | "INNER" | "RIGHT",
    rel: any,
    alias: string,
    sourceAlias: string,
    resolver: RelationMetadataResolver,
    andSelect = false,
  ): this {
    const RelatedEntity = rel.getMappingEntity() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Entity metadata not found for ${RelatedEntity.name}.`,
      );
    }

    // FK column on source entity
    const sourceEntry = this.aliasRegistry.get(sourceAlias);
    const joinColumn = sourceEntry
      ? joinColumnIn(sourceEntry.propertyToColumnMap, rel)
      : (rel.joinColumn ?? `${rel.columnName}_id`);

    // PK column on related entity
    const referencedColumn = this.keyColumnIn(relatedMeta, rel.references);

    // Register alias
    const propToCol = this.buildPropertyToColumnMapFromMetadata(relatedMeta);
    this.aliasRegistry.set(alias, {
      entity: RelatedEntity,
      tableName: relatedMeta.name,
      propertyToColumnMap: propToCol,
    });

    const condition = this.columnsEqual(
      this.relationColumnPairs(resolver, rel, RelatedEntity, [joinColumn, referencedColumn]).map(
        ([fk, ref]) => [
          internalState(this).databaseColumn(sourceAlias, fk),
          `${this.em.wrap(alias)}.${this.em.wrap(ref)}`,
        ],
      ),
    );

    this.joinClauses.push({
      type,
      table: relatedMeta.name,
      alias,
      condition,
      joinedEntity: RelatedEntity,
      relationJoin: true,
      // The join column names a row of the entity's own table, also when the
      // entity is the root of a TABLE_PER_CLASS hierarchy.
      source: this.hierarchyJoinSource(RelatedEntity, andSelect, false),
    });
    if (type !== "RIGHT") internalState(this).toOneAliases.add(alias);
    if (andSelect)
      this.appendJoinedColumnsToSelect(alias, propToCol, {
        sourceAlias,
        property: rel.columnName,
        kind: "many-to-one",
        entity: RelatedEntity,
      });
    return this;
  }

  protected addRelationJoinFromOneToMany(
    type: "LEFT" | "INNER" | "RIGHT",
    rel: any,
    alias: string,
    sourceAlias: string,
    sourceEntity: ClazzType<any>,
    resolver: RelationMetadataResolver,
    andSelect = false,
  ): this {
    const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Entity metadata not found for ${RelatedEntity.name}.`,
      );
    }

    // Find the ManyToOne on the related entity that maps back
    const relatedM2Os = resolver.resolveManyToOneMetadata(RelatedEntity);
    const reverseRel = relatedM2Os.find((r) => r.columnName === rel.mappedBy);

    const spansUnion = this.markUnionAlias(alias, RelatedEntity);
    const propToCol = this.joinedPropertyToColumn(alias, relatedMeta);

    // FK column on related entity
    let fkColumn: string;
    if (reverseRel?.joinColumn) {
      fkColumn = reverseRel.joinColumn;
    } else {
      // fallback: use mappedById from propToCol, or convention
      fkColumn = propToCol.get(`${rel.mappedBy}Id`) ?? `${rel.mappedBy}_id`;
    }

    // The column of the source entity the FK holds: the one the owning
    // ManyToOne references, otherwise the primary key.
    const sourceMeta = resolver.resolveEntityMetadata(sourceEntity);
    const pk = sourceMeta ? this.keyColumnIn(sourceMeta, reverseRel?.references) : "id";

    this.aliasRegistry.set(alias, {
      entity: RelatedEntity,
      tableName: relatedMeta.name,
      propertyToColumnMap: propToCol,
    });

    const condition = this.columnsEqual(
      this.relationColumnPairs(resolver, reverseRel ?? {}, sourceEntity, [fkColumn, pk]).map(
        ([fk, ref]) => [
          internalState(this).databaseColumn(sourceAlias, ref),
          `${this.em.wrap(alias)}.${this.em.wrap(fk)}`,
        ],
      ),
    );

    this.joinClauses.push({
      type,
      table: relatedMeta.name,
      alias,
      condition,
      joinedEntity: RelatedEntity,
      relationJoin: true,
      source: this.hierarchyJoinSource(RelatedEntity, andSelect, spansUnion),
    });
    if (andSelect)
      this.appendJoinedColumnsToSelect(alias, propToCol, {
        sourceAlias,
        property: rel.propertyKey,
        kind: "one-to-many",
        entity: RelatedEntity,
      });
    return this;
  }

  protected addRelationJoinFromOneToOne(
    type: "LEFT" | "INNER" | "RIGHT",
    rel: any,
    alias: string,
    sourceAlias: string,
    resolver: RelationMetadataResolver,
    andSelect = false,
  ): this {
    const RelatedEntity = (rel.getRelatedEntity ?? rel.getMappingEntity)() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `Entity metadata not found for ${RelatedEntity.name}.`,
      );
    }

    const pairs = this.oneToOneColumnPairs(resolver, rel, sourceAlias, RelatedEntity, relatedMeta);

    // The join column of the owning side names a row of the root's own table;
    // the inverse side is reached from any table of the hierarchy.
    const spansUnion = !rel.joinColumn && this.markUnionAlias(alias, RelatedEntity);
    const propToCol = this.joinedPropertyToColumn(alias, relatedMeta);
    this.aliasRegistry.set(alias, {
      entity: RelatedEntity,
      tableName: relatedMeta.name,
      propertyToColumnMap: propToCol,
    });

    const condition = this.columnsEqual(
      pairs.map(([sourceColumn, relatedColumn]) => [
        internalState(this).databaseColumn(sourceAlias, sourceColumn),
        `${this.em.wrap(alias)}.${this.em.wrap(relatedColumn)}`,
      ]),
    );

    this.joinClauses.push({
      type,
      table: relatedMeta.name,
      alias,
      condition,
      joinedEntity: RelatedEntity,
      relationJoin: true,
      source: this.hierarchyJoinSource(RelatedEntity, andSelect, spansUnion),
    });
    if (type !== "RIGHT" && !spansUnion) internalState(this).toOneAliases.add(alias);
    if (andSelect)
      this.appendJoinedColumnsToSelect(alias, propToCol, {
        sourceAlias,
        property: rel.propertyKey,
        kind: "one-to-one",
        entity: RelatedEntity,
      });
    return this;
  }

  /**
   * The columns relation `rel` joins on, as `[join column, referenced
   * column]` pairs: `single` for a key of one column, or for a key over
   * several columns each of its columns with the column of `Referenced` it
   * holds.
   */
  private relationColumnPairs(
    resolver: RelationMetadataResolver,
    rel: any,
    Referenced: ClazzType<any>,
    single: [joinColumn: string, referencedColumn: string],
  ): Array<[joinColumn: string, referencedColumn: string]> {
    if (isCompositeJoin(rel)) {
      const pairs = resolver.resolveJoinColumnPairs(rel, Referenced);
      if (pairs) return pairs.map((pair) => [pair.joinColumn, pair.referenced.name]);
    }
    return [single];
  }

  /** `left = right` for each pair of column references, joined by AND. */
  private columnsEqual(pairs: ReadonlyArray<[left: string, right: string]>): Sql {
    const conditions = pairs.map(([left, right]) => Conditions.compareColumns(left, "=", right));
    return conditions.length === 1 ? conditions[0] : join(conditions, " AND ");
  }

  /**
   * The column of `metadata` a join column holds: the one `references` names
   * (by DB column or property), otherwise the primary key.
   */
  private keyColumnIn(metadata: EntityScannerMetadata, references: string | undefined): string {
    if (references) {
      const named = referencedColumnIn(metadata.columns, references);
      if (named) return named.name;
    }
    return this.findPrimaryColumn(metadata) ?? "id";
  }

  /**
   * The columns a OneToOne joins on, as `[source column, related column]`
   * pairs. The owning side holds the join column and the related entity its
   * primary key. The inverse side is joined through the owning OneToOne its
   * `inverseSide` names: the source's primary key against the related
   * entity's join column.
   */
  private oneToOneColumnPairs(
    resolver: RelationMetadataResolver,
    rel: any,
    sourceAlias: string,
    RelatedEntity: ClazzType<any>,
    relatedMeta: EntityScannerMetadata,
  ): Array<[sourceColumn: string, relatedColumn: string]> {
    const sourceEntry = this.aliasRegistry.get(sourceAlias);
    if (rel.joinColumn) {
      const joinColumn = sourceEntry
        ? joinColumnIn(sourceEntry.propertyToColumnMap, { columnName: rel.propertyKey, joinColumn: rel.joinColumn })
        : rel.joinColumn;
      const referencedColumn = this.findPrimaryColumn(relatedMeta) ?? "id";
      return this.relationColumnPairs(resolver, rel, RelatedEntity, [joinColumn, referencedColumn]);
    }

    const sourceEntity = (sourceEntry?.entity ?? this.entity) as ClazzType<any>;
    const owner = resolver
      .resolveOneToOneMetadata(RelatedEntity)
      .find((r) => r.propertyKey === rel.inverseSide && !!r.joinColumn);
    if (!owner?.joinColumn) {
      throw new InvalidQueryError(
        `Relation "${rel.propertyKey}" of "${sourceEntity.name}" cannot be joined: it is the inverse side of a OneToOne` +
          (rel.inverseSide
            ? ` and "${rel.inverseSide}" on "${RelatedEntity.name}" holds no join column.`
            : ` and names no inverseSide on "${RelatedEntity.name}".`),
        `Give the owning side its column (@RelationColumn on "${RelatedEntity.name}") and name it in inverseSide.`,
      );
    }
    const sourceMeta = resolver.resolveEntityMetadata(sourceEntity);
    const primaryKey = (sourceMeta && this.findPrimaryColumn(sourceMeta)) ?? "id";
    return this.relationColumnPairs(resolver, { ...owner, references: undefined }, sourceEntity, [
      owner.joinColumn,
      primaryKey,
    ]).map(([ownerColumn, sourceColumn]): [string, string] => [sourceColumn, ownerColumn]);
  }

  protected findPrimaryColumn(metadata: EntityScannerMetadata): string | null {
    const pk = metadata.columns.find(
      (c: ColumnMetadata) => c.options?.primary || (c.options as any)?.autoIncrement,
    );
    return pk?.name ?? null;
  }

  /**
   * Build a correlated EXISTS subquery for a relation.
   * Used by `whereHas()`, `whereNotHas()`.
   *
   * @returns A `Sql` fragment: `SELECT 1 FROM related_table WHERE correlation [AND ...]`
   */
  protected buildRelationExistsSubquery(
    propertyName: string,
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    return this.buildRelationSubquery(propertyName, "exists", fn);
  }

  /**
   * Build a correlated COUNT subquery for a relation.
   * Used by `withCount()`.
   *
   * @returns A `Sql` fragment: `SELECT COUNT(*) FROM related_table WHERE correlation [AND ...]`
   */
  protected buildRelationCountSubquery(
    propertyName: string,
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    return this.buildRelationSubquery(propertyName, "count", fn);
  }

  /**
   * Core helper: build a correlated subquery (EXISTS or COUNT) for a relation.
   */
  protected buildRelationSubquery(
    propertyName: string,
    mode: "exists" | "count",
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    const resolver = emInternals(this.em).resolver;
    if (!resolver) {
      throw new OrmError(
        OrmErrorCode.ENTITY_METADATA_NOT_FOUND,
        `EntityManager not connected. Cannot resolve relation metadata.`,
      );
    }

    // Determine source
    let sourceAlias = this.alias;
    let sourceEntity = this.entity as ClazzType<any>;
    let relationProp = propertyName;

    const dotIndex = propertyName.indexOf(".");
    if (dotIndex > 0) {
      sourceAlias = propertyName.substring(0, dotIndex);
      relationProp = propertyName.substring(dotIndex + 1);
      const entry = this.aliasRegistry.get(sourceAlias);
      if (entry) sourceEntity = entry.entity;
    }

    // Try ManyToOne
    const manyToOnes = resolver.resolveManyToOneMetadata(sourceEntity);
    const m2oRel = manyToOnes.find((r) => r.columnName === relationProp);
    if (m2oRel) {
      return this.buildM2OSubquery(m2oRel, sourceAlias, resolver, mode, fn);
    }

    // Try OneToMany
    const oneToManys = resolver.resolveOneToManyMetadata(sourceEntity);
    const o2mRel = oneToManys.find((r) => r.propertyKey === relationProp);
    if (o2mRel) {
      return this.buildO2MSubquery(o2mRel, sourceAlias, sourceEntity, resolver, mode, fn);
    }

    // Try OneToOne
    const oneToOnes = resolver.resolveOneToOneMetadata(sourceEntity);
    const o2oRel = oneToOnes.find((r) => r.propertyKey === relationProp);
    if (o2oRel) {
      return this.buildO2OSubquery(o2oRel, sourceAlias, resolver, mode, fn);
    }

    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `No relation found for property "${relationProp}" on entity ${sourceEntity.name}. ` +
        `Available ManyToOne: [${manyToOnes.map((r) => r.columnName).join(", ")}], ` +
        `OneToMany: [${oneToManys.map((r) => r.propertyKey).join(", ")}], ` +
        `OneToOne: [${oneToOnes.map((r) => r.propertyKey).join(", ")}].`,
    );
  }

  private buildM2OSubquery(
    rel: any,
    sourceAlias: string,
    resolver: RelationMetadataResolver,
    mode: "exists" | "count",
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    const RelatedEntity = rel.getMappingEntity() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(OrmErrorCode.ENTITY_METADATA_NOT_FOUND, `Entity metadata not found for ${RelatedEntity.name}.`);
    }

    const sourceEntry = this.aliasRegistry.get(sourceAlias);
    const joinColumn = sourceEntry
      ? joinColumnIn(sourceEntry.propertyToColumnMap, rel)
      : (rel.joinColumn ?? `${rel.columnName}_id`);
    const referencedColumn = this.keyColumnIn(relatedMeta, rel.references);

    const innerAlias = `__sub_${rel.columnName}`;

    const correlation = this.relationColumnPairs(resolver, rel, RelatedEntity, [joinColumn, referencedColumn]).map(
      ([fk, ref]): [string, string] => [
        `${this.em.wrap(innerAlias)}.${this.em.wrap(ref)}`,
        internalState(this).databaseColumn(sourceAlias, fk),
      ],
    );

    return this.correlatedSubquery(RelatedEntity, relatedMeta, innerAlias, correlation, false, mode, fn);
  }

  private buildO2MSubquery(
    rel: any,
    sourceAlias: string,
    sourceEntity: ClazzType<any>,
    resolver: RelationMetadataResolver,
    mode: "exists" | "count",
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    const RelatedEntity = rel.getRelatedEntity() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(OrmErrorCode.ENTITY_METADATA_NOT_FOUND, `Entity metadata not found for ${RelatedEntity.name}.`);
    }

    const relatedM2Os = resolver.resolveManyToOneMetadata(RelatedEntity);
    const reverseRel = relatedM2Os.find((r) => r.columnName === rel.mappedBy);
    const propToCol = this.buildPropertyToColumnMapFromMetadata(relatedMeta);

    let fkColumn: string;
    if (reverseRel?.joinColumn) {
      fkColumn = reverseRel.joinColumn;
    } else {
      fkColumn = propToCol.get(`${rel.mappedBy}Id`) ?? `${rel.mappedBy}_id`;
    }

    const sourceMeta = resolver.resolveEntityMetadata(sourceEntity);
    const pk = sourceMeta ? this.keyColumnIn(sourceMeta, reverseRel?.references) : "id";

    const innerAlias = `__sub_${rel.propertyKey}`;

    const correlation = this.relationColumnPairs(resolver, reverseRel ?? {}, sourceEntity, [fkColumn, pk]).map(
      ([fk, ref]): [string, string] => [
        `${this.em.wrap(innerAlias)}.${this.em.wrap(fk)}`,
        internalState(this).databaseColumn(sourceAlias, ref),
      ],
    );

    return this.correlatedSubquery(RelatedEntity, relatedMeta, innerAlias, correlation, true, mode, fn);
  }

  private buildO2OSubquery(
    rel: any,
    sourceAlias: string,
    resolver: RelationMetadataResolver,
    mode: "exists" | "count",
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    const RelatedEntity = (rel.getRelatedEntity ?? rel.getMappingEntity)() as ClazzType<any>;
    const relatedMeta = resolver.resolveEntityMetadata(RelatedEntity);
    if (!relatedMeta) {
      throw new OrmError(OrmErrorCode.ENTITY_METADATA_NOT_FOUND, `Entity metadata not found for ${RelatedEntity.name}.`);
    }

    const innerAlias = `__sub_${rel.propertyKey}`;

    const correlation = this.oneToOneColumnPairs(resolver, rel, sourceAlias, RelatedEntity, relatedMeta).map(
      ([sourceColumn, relatedColumn]): [string, string] => [
        `${this.em.wrap(innerAlias)}.${this.em.wrap(relatedColumn)}`,
        internalState(this).databaseColumn(sourceAlias, sourceColumn),
      ],
    );

    return this.correlatedSubquery(RelatedEntity, relatedMeta, innerAlias, correlation, !rel.joinColumn, mode, fn);
  }

  /**
   * `SELECT 1` or `SELECT COUNT(*)` over the rows of `RelatedEntity` that
   * `correlation` ties to a row of the outer query, each pair a column of
   * the subquery and one of the outer. `inverse` is the side without the
   * join column, which the rows of any table of a hierarchy may point at.
   */
  private correlatedSubquery(
    RelatedEntity: ClazzType<any>,
    relatedMeta: EntityScannerMetadata,
    innerAlias: string,
    correlation: ReadonlyArray<[inner: string, outer: string]>,
    inverse: boolean,
    mode: "exists" | "count",
    fn?: (subQb: SelectQueryBuilder<any, any>) => void,
  ): Sql {
    const subQb = newSelectQueryBuilder<any>(RelatedEntity, innerAlias, this.em);
    const spansUnion = inverse && subQb.markUnionAlias(innerAlias, RelatedEntity);
    subQb.propertyToColumnMap = subQb.joinedPropertyToColumn(innerAlias, relatedMeta);
    subQb.aliasRegistry.set(innerAlias, {
      entity: RelatedEntity,
      tableName: relatedMeta.name,
      propertyToColumnMap: subQb.propertyToColumnMap,
    });
    subQb.dialectExpression = this.dialectExpression;
    // The subquery inherits the outer builder's soft-delete stance as it
    // stands when the relation predicate is declared; the callback may
    // still lift it per relation with `sub.withDeleted()`.
    subQb.withDeletedFlag = this.withDeletedFlag;
    subQb.withoutTenantScopeFlag = this.withoutTenantScopeFlag;

    for (const [inner, outer] of correlation) {
      subQb.whereClauses.push(Conditions.compareColumns(inner, "=", outer));
    }
    if (fn) fn(subQb);

    const subtype = subtypePredicate(this.em, RelatedEntity, innerAlias);
    if (subtype) subQb.whereClauses.push(subtype);
    subQb.appendSoftDeletePredicate(subQb.whereClauses, RelatedEntity, innerAlias);
    this.appendTenantPredicate(subQb.whereClauses, RelatedEntity, innerAlias);

    const innerWhere = subQb.whereClauses.length > 0
      ? sql`WHERE ${join(subQb.whereClauses, " AND ")}`
      : sql``;

    const source = this.hierarchyJoinSource(RelatedEntity, false, spansUnion);
    const from = source ? sql`(${source})` : raw(this.em.wrapTable(relatedMeta.name));
    return sql`SELECT ${raw(mode === "exists" ? "1" : "COUNT(*)")} FROM ${from} AS ${raw(this.em.wrap(innerAlias))} ${innerWhere}`;
  }

  /**
   * Records that `alias` reads the UNION ALL of `entity`'s hierarchy when it
   * is a TABLE_PER_CLASS root with subclasses, and says whether it is one.
   */
  private markUnionAlias(alias: string, entity: ClazzType<any>): boolean {
    const inheritance = joinedSourceContext(this.em)?.inheritanceResolver;
    if (!inheritance || !isTpcPolymorphicRoot(inheritance, entity)) return false;
    internalState(this).unionAliases.add(alias);
    return true;
  }

  /** The property map of a joined entity, subclass properties included over a UNION ALL. */
  private joinedPropertyToColumn(alias: string, metadata: EntityScannerMetadata): Map<string, string> {
    const overUnion = internalState(this).unionAliases.has(alias);
    return (
      (overUnion && emInternals(this.em)._ctx?.buildReadPropertyToColumnMap?.(metadata)) ||
      this.buildPropertyToColumnMapFromMetadata(metadata)
    );
  }

  /**
   * The derived table a JOIN of `entity` reads when the entity spans several
   * tables; undefined reads the entity's own table.
   *
   * - The root of a TABLE_PER_CLASS hierarchy, when `spansUnion`, is the
   *   UNION ALL of every concrete table, as find(Root) reads it.
   * - A child keeps its inherited columns on the root's table: its table is
   *   joined to the root's, so `alias.column` reads every column of the
   *   child, as find(Child) does.
   * - The root, when the JOIN selects it (`andSelect`), is joined to every
   *   subclass table, each subclass's own columns named
   *   `<childTable>_<column>`, so each row is built as its subclass. A JOIN
   *   that only filters reads the root's table, which holds every column
   *   the root declares.
   */
  private hierarchyJoinSource(
    entity: ClazzType<any>,
    andSelect: boolean,
    spansUnion: boolean,
  ): Sql | undefined {
    const ctx = joinedSourceContext(this.em);
    if (!ctx) return undefined;
    if (spansUnion) return buildTpcUnionSource(ctx, entity);
    if (isJoinedChild(ctx.inheritanceResolver, entity)) {
      return buildJoinedChildSelect(ctx, entity) ?? undefined;
    }
    if (!andSelect || !isJoinedPolymorphicRoot(ctx.inheritanceResolver, entity)) return undefined;
    const metadata = ctx.resolver.resolveEntityMetadata(entity);
    if (!metadata) return undefined;
    const columns = readColumns(this.em, entity, metadata, this.buildPropertyToColumnMapFromMetadata(metadata));
    return buildJoinedRootSelect(ctx, entity, columns) ?? undefined;
  }
}
