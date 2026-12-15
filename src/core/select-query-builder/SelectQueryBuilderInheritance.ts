/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { raw } from "../../utils/sqlTag";
import { Conditions } from "../Conditions";
import { singleTableRowShape } from "../SingleTableRows";
import type { InheritanceResolver } from "../InheritanceResolver";
import type { RelationMetadataResolver } from "../RelationMetadataResolver";
import {
  collectTableComputedColumns,
  declaredComputedColumns,
} from "../generators/entityColumns";
import {
  buildTpcUnionSource,
  hierarchyRowColumns,
  pruneTpcSiblingColumns,
} from "../TpcUnionSource";
import {
  joinedRootColumnQualifier,
  joinedSubclassColumns,
} from "../JoinedChildSource";
import { emInternals, internalState } from "./SelectQueryBuilderCore";
import { SelectQueryBuilderRelationJoins } from "./SelectQueryBuilderRelationJoins";

/**
 * The inheritance mapping of `SelectQueryBuilder`: how a query of an entity
 * in a SINGLE_TABLE, JOINED or TABLE_PER_CLASS hierarchy reads its table or
 * tables, set up once by `applyInheritance()`.
 *
 * @internal
 */
export abstract class SelectQueryBuilderInheritance<T> extends SelectQueryBuilderRelationJoins<T> {
  /**
   * Apply inheritance strategy setup. Called automatically by EntityManager.createQueryBuilder()
   * when the entity participates in an inheritance hierarchy.
   *
   * - **STI child:** auto-adds discriminator WHERE clause
   * - **STI root:** enables polymorphic deserialization in getMany()
   * - **TPT child:** auto INNER JOINs parent table, routes columns correctly
   * - **TPT root:** LEFT JOINs all child tables, polymorphic deserialization
   * - **TPC child:** no changes (each child has its own table)
   * - **TPC root:** replaces FROM with UNION ALL subquery, polymorphic deserialization
   *
   * @internal
   */
  applyInheritance(
    ir: InheritanceResolver,
    resolver: RelationMetadataResolver,
  ): this {
    const strategy = ir.getStrategy(this.entity);
    if (!strategy) return this;

    this.inheritanceStrategy = strategy;
    this.isInheritanceChild = ir.isChildEntity(this.entity);
    this.isPolymorphicQuery = ir.isPolymorphicQuery(this.entity);

    const discCol = ir.getDiscriminatorColumn(this.entity);
    this.discriminatorColumnName = discCol?.name ?? "dtype";

    if (this.isPolymorphicQuery) {
      this.discriminatorMap = ir.buildDiscriminatorMap(this.entity);
      if (strategy !== "JOINED") {
        const columns = hierarchyRowColumns(
          { inheritanceResolver: ir, resolver },
          this.entity,
        );
        if (!columns.includes(this.discriminatorColumnName)) {
          columns.push(this.discriminatorColumnName);
        }
        internalState(this).polymorphicRootColumns = columns;
      }
    }

    switch (strategy) {
      case "SINGLE_TABLE":
        this.applySTI(ir, resolver);
        break;
      case "JOINED":
        this.applyTPT(ir, resolver);
        break;
      case "TABLE_PER_CLASS":
        this.applyTPC(ir, resolver);
        break;
    }

    return this;
  }

  private applySTI(ir: InheritanceResolver, resolver: RelationMetadataResolver): void {
    internalState(this).stiRowShape = singleTableRowShape({ inheritanceResolver: ir, resolver }, this.entity);
    // STI child: auto-add discriminator WHERE
    if (this.isInheritanceChild) {
      const discVal = ir.getDiscriminatorValue(this.entity);
      if (discVal && this.discriminatorColumnName) {
        this.whereClauses.push(
          Conditions.equals(
            `${this.em.wrap(this.alias)}.${this.em.wrap(this.discriminatorColumnName)}`,
            discVal,
          ),
        );
      }
    }
    // STI root (polymorphic): discriminatorMap already set — getMany() handles deserialization
  }

  private applyTPT(ir: InheritanceResolver, resolver: RelationMetadataResolver): void {
    const metadata = resolver.resolveEntityMetadata(this.entity);
    if (!metadata) return;

    const pk = metadata.columns.find((c: any) => c.options?.primary);
    if (!pk) return;

    if (this.isInheritanceChild) {
      // TPT child: INNER JOIN parent table
      const root = ir.getRoot(this.entity)!;
      const rootMeta = resolver.resolveEntityMetadata(root);
      if (!rootMeta) return;

      const rootTableName = rootMeta.name;
      const tableName = metadata.name;
      const parentAlias = "__inh";

      // Identify which columns belong to parent vs child
      const pkColNames = new Set(
        metadata.columns
          .filter((c: any) => c.options?.primary)
          .map((c: any) => c.name),
      );
      const rootColNames = new Set(
        rootMeta.columns.map((c: any) => c.name),
      );
      // The root's generated columns live on the root's table, next to the
      // columns their expressions read; the child's own on the child's.
      const rootComputed = declaredComputedColumns(root).map((c) => c.name);
      const parentOnlyColumns = new Set<string>(rootComputed);
      for (const colName of rootColNames) {
        if (!pkColNames.has(colName)) {
          parentOnlyColumns.add(colName);
        }
      }

      this.tptParentInfo = { alias: parentAlias, tableName: rootTableName, parentOnlyColumns };

      // Build explicit SELECT column list: child own columns + parent columns
      const selectCols: string[] = [];
      for (const col of metadata.columns) {
        const isRootOnly = rootColNames.has(col.name) && !pkColNames.has(col.name);
        if (!isRootOnly) {
          selectCols.push(`${this.em.wrap(this.alias)}.${this.em.wrap(col.name)}`);
        }
      }
      for (const computed of collectTableComputedColumns(this.entity)) {
        selectCols.push(`${this.em.wrap(this.alias)}.${this.em.wrap(computed.name)}`);
      }
      for (const col of rootMeta.columns) {
        if (!pkColNames.has(col.name)) {
          selectCols.push(`${this.em.wrap(parentAlias)}.${this.em.wrap(col.name)}`);
        }
      }
      for (const name of rootComputed) {
        selectCols.push(`${this.em.wrap(parentAlias)}.${this.em.wrap(name)}`);
      }
      this.tptSelectColumns = selectCols;

      // Add INNER JOIN
      const joinCond = sql`${raw(`${this.em.wrap(this.alias)}.${this.em.wrap(pk.name)}`)
        } = ${raw(`${this.em.wrap(parentAlias)}.${this.em.wrap(pk.name)}`)}`;
      this.joinClauses.push({
        type: "INNER",
        table: rootTableName,
        alias: parentAlias,
        condition: joinCond,
      });

      // Register parent in alias registry
      const parentPropMap = this.buildPropertyToColumnMapFromMetadata(rootMeta);
      this.aliasRegistry.set(parentAlias, {
        entity: root,
        tableName: rootTableName,
        propertyToColumnMap: parentPropMap,
      });
    } else if (this.isPolymorphicQuery) {
      // TPT root (polymorphic): LEFT JOIN all child tables
      const tableName = metadata.name;
      const children = ir.getConcreteEntities(this.entity).filter((c) => c !== this.entity);
      const extraSelectCols: string[] = [];
      const childPrefixMap = new Map<string, string>();

      for (const ChildEntity of children) {
        const childMeta = resolver.resolveEntityMetadata(ChildEntity);
        if (!childMeta) continue;
        const childTableName = childMeta.name;
        const dv = ir.getDiscriminatorValue(ChildEntity);

        // LEFT JOIN child table on PK
        const joinCond = sql`${raw(`${this.em.wrap(this.alias)}.${this.em.wrap(pk.name)}`)
          } = ${raw(`${this.em.wrap(childTableName)}.${this.em.wrap(pk.name)}`)}`;
        this.joinClauses.push({
          type: "LEFT",
          table: childTableName,
          alias: childTableName,
          condition: joinCond,
        });

        if (dv) {
          childPrefixMap.set(dv, childTableName);
        }
      }

      // Each child's own columns — generated ones and the join columns of
      // the relations it declares included — with prefix aliases, as find()
      // reads them.
      const sourceContext = {
        inheritanceResolver: ir,
        resolver,
        wrap: (n: string) => this.em.wrap(n),
      };
      extraSelectCols.push(
        ...joinedSubclassColumns(sourceContext, this.entity).map((col) => col.select),
      );

      this.tptPolymorphicSelectColumns = extraSelectCols;
      this.tptChildPrefixMap = childPrefixMap;
      this.tptRootColumn = joinedRootColumnQualifier(sourceContext, this.entity, {
        root: (column) => `${this.em.wrap(this.alias)}.${this.em.wrap(column)}`,
        child: (table, column) => `${this.em.wrap(table)}.${this.em.wrap(column)}`,
      });
    }
  }

  private applyTPC(ir: InheritanceResolver, resolver: RelationMetadataResolver): void {
    if (!this.isPolymorphicQuery) return;

    // TPC root (polymorphic): FROM is the UNION ALL over every concrete table
    const discColumn = this.discriminatorColumnName ?? "dtype";
    this.tpcFromSql = buildTpcUnionSource(
      {
        inheritanceResolver: ir,
        resolver,
        wrap: (n) => this.em.wrap(n),
        wrapTable: (n) => this.em.wrapTable(n),
        typedNullPadding: emInternals(this.em)._ctx?.isPostgres?.() ?? false,
      },
      this.entity,
      discColumn,
    );
    internalState(this).tpcRowPruner = (rows) =>
      pruneTpcSiblingColumns(
        { inheritanceResolver: ir, resolver },
        this.entity,
        rows,
        discColumn,
      );
  }
}
