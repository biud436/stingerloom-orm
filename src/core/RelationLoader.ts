/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../utils";
import { ColumnMetadata } from "../scanner";
import { TransactionSessionManager } from "../dialects/TransactionSessionManager";
import sql, { Sql, join, raw, type RawValue } from "../utils/sqlTag";
import { RawQueryBuilderFactory } from "./RawQueryBuilderFactory";
import { ResultTransformerFactory } from "./ResultTransformerFactory";
import { QueryResult } from "../types/QueryResult";
import {
  RelationMetadataResolver,
  isCompositeJoin,
  referencedColumnIn,
  type JoinColumnPair,
} from "./RelationMetadataResolver";
import type { JoinColumnRef } from "../decorators/RelationColumn";
import { compositeKeyOf } from "./entity-manager/CompositeKey";
import { EntityManagerInternals } from "./EntityManagerInternals";
import { Conditions } from "./Conditions";
import {
  buildTpcUnionSource,
  isTpcPolymorphicRoot,
  pruneTpcSiblingColumns,
  TPC_UNION_ALIAS,
  tpcSourceContextOf,
} from "./TpcUnionSource";
import type {
  ManyToManyMetadata,
  ManyToOneMetadata,
  OneToManyMetadata,
  OneToOneMetadata,
} from "../decorators";
import type { RelationQueryOptions, RelationTree, RelationTreeNode } from "./RelationTree";
import type { RelationCountSpec } from "./RelationCount";
import { relationTargetOf } from "./RelationNameValidator";
import { resolveWhereClause } from "./WhereResolver";
import { RelationWhereFilterBuilder } from "./RelationWhereFilter";
import { createDialectExpression } from "../dialects/DialectExpression";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import {
  buildJoinedChildSelect,
  buildJoinedRootSelect,
  isJoinedChild,
  isJoinedPolymorphicRoot,
  joinedRootColumnQualifier,
  joinedSubclassColumns,
} from "./JoinedChildSource";
import { polymorphicRowClassifier } from "./PolymorphicRows";

/** Alias of the per-parent row number a paged collection read ranks by. */
const ROW_NUMBER_ALIAS = "__stg_rn";
/** Alias of the derived table a paged collection read filters by row number. */
const PAGED_ALIAS = "__stg_paged";
/** Aliases of the parent key and the count a batched relation count selects. */
const COUNT_KEY_ALIAS = "__stg_count_key";
const COUNT_ALIAS = "__stg_count";
/**
 * How many parent keys one batched `IN (...)` binds. Every driver caps the
 * bind parameters of a statement — SQLite at 999 before 3.32, PostgreSQL
 * and MySQL at 65,535 — and a nested level's parent set is bounded by the
 * data, not by the read's `limit`, so a level is read in slices of this
 * size and the slices merged.
 */
const IN_CHUNK_SIZE: Record<string, number> = { sqlite: 900 };
const DEFAULT_IN_CHUNK_SIZE = 10_000;

/**
 * A loaded entity instance viewed as a property-indexable record. Relation
 * loading reads parent PKs and writes loaded relations by property key onto
 * instances the caller typed as `T`; this alias names that dynamic access.
 */
type EntityRecord = Record<string, unknown>;

/**
 * Handler for relation sub-query loading (OneToMany, ManyToMany, OneToOne).
 * Invoked on behalf of EntityManager.
 *
 * Every relation load uses a batched IN query to avoid N+1 problems.
 */
export class RelationLoader {
  /** Inverse `@OneToOne` relations already warned about more than one owner. */
  private readonly sharedOwnerWarned = new Set<string>();

  constructor(
    private readonly resolver: RelationMetadataResolver,
    private readonly ctx: EntityManagerInternals,
  ) {}

  /**
   * Normalizes the caller's parent result(s) into an array of indexable
   * records — the single widening point for the dynamic property access
   * every loader below performs.
   */
  private toParentRecords<T>(parentResults: T | T[]): EntityRecord[] {
    const parents = Array.isArray(parentResults)
      ? parentResults
      : [parentResults];
    return parents as unknown as EntityRecord[];
  }

  /**
   * Where a batched read of `RelatedEntity` rows comes from, and how its rows
   * become entities.
   *
   * A TABLE_PER_CLASS root keeps only its own instances in its table; its
   * subclasses' rows live in theirs. A relation targeting the root is read
   * from the UNION ALL over every concrete table and each row instantiated
   * as its subclass, as find() on the root reads them — reading the root's
   * table alone left out every subclass row.
   *
   * `subclasses` is off for a read that only counts rows: it needs no
   * subclass columns (see {@link relatedTable}).
   */
  private relatedRowSource(
    RelatedEntity: ClazzType<any>,
    relatedMetadata: { name?: string; columns: ColumnMetadata[] },
    subclasses = true,
    relation?: RelationTreeNode,
  ): {
    columns: string[];
    from: Sql | string;
    alias?: string;
    /** The name the statement qualifies the related entity's columns by. */
    qualifier: string;
    /** The rows as entities, leaving out the keys in `omit`. */
    toEntities: (rows: any[], omit?: readonly string[]) => any[];
  } {
    const transformer = ResultTransformerFactory.create();
    const inheritanceResolver = this.ctx.getInheritanceResolver();
    if (isTpcPolymorphicRoot(inheritanceResolver, RelatedEntity)) {
      const tpcContext = tpcSourceContextOf(this.ctx, this.resolver);
      const discColumn =
        inheritanceResolver.getDiscriminatorColumn(RelatedEntity)?.name ?? "dtype";
      const discMap = inheritanceResolver.buildDiscriminatorMap(RelatedEntity);
      return {
        columns: [`${this.ctx.wrap(TPC_UNION_ALIAS)}.*`],
        from: sql`(${buildTpcUnionSource(tpcContext, RelatedEntity)})`,
        alias: this.ctx.wrap(TPC_UNION_ALIAS),
        qualifier: TPC_UNION_ALIAS,
        toEntities: (rows, omit) =>
          transformer.toPolymorphicEntities(
            RelatedEntity,
            {
              results: pruneTpcSiblingColumns(
                tpcContext,
                RelatedEntity,
                omit ? rows.map((row) => RelationLoader.withoutAliases(row, omit)) : rows,
                discColumn,
              ),
            } as QueryResult,
            discMap,
            discColumn,
          ),
      };
    }
    const tableName = relatedMetadata.name ?? RelatedEntity.name;
    return {
      columns: this.relatedColumns(RelatedEntity, relatedMetadata, subclasses, relation).map((name) =>
        this.ctx.wrap(name),
      ),
      ...this.relatedTable(RelatedEntity, tableName, subclasses),
      qualifier: tableName,
      toEntities: (rows, omit) => this.hydrateRelated(RelatedEntity, rows, omit),
    };
  }

  /**
   * The FROM of a batched read of `RelatedEntity` rows under `tableName`:
   * the table, or a derived table aliased by `tableName` — so a column
   * qualified by that name, or left unqualified, reads the derived table —
   * when the target spans tables of a JOINED hierarchy:
   *
   * - a child keeps its inherited columns on the root's table, so it is read
   *   as its table joined to the root's, every column of the child as
   *   find(Child) reads it;
   * - with `subclasses`, the root is read as its table joined to every
   *   subclass table, each subclass's own columns named
   *   `<childTable>_<column>` (see {@link relatedColumns}), so each row can
   *   be built as its subclass. A read that only counts rows leaves it off.
   */
  private relatedTable(
    RelatedEntity: ClazzType<any>,
    tableName: string,
    subclasses = true,
  ): { from: Sql | string; alias?: string } {
    const inheritanceResolver = this.ctx.getInheritanceResolver();
    let select: Sql | null = null;
    if (isJoinedChild(inheritanceResolver, RelatedEntity)) {
      select = buildJoinedChildSelect(tpcSourceContextOf(this.ctx, this.resolver), RelatedEntity);
    } else if (subclasses && isJoinedPolymorphicRoot(inheritanceResolver, RelatedEntity)) {
      const metadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      select = metadata
        ? buildJoinedRootSelect(
            tpcSourceContextOf(this.ctx, this.resolver),
            RelatedEntity,
            this.readColumns(RelatedEntity, metadata),
          )
        : null;
    }
    if (select) return { from: sql`(${select})`, alias: this.ctx.wrap(tableName) };
    return { from: this.ctx.wrapTable(tableName) };
  }

  /**
   * The columns a batched read selects of `RelatedEntity`: those find()
   * reads of it ({@link readColumns}) — or those the `select` of `relation`
   * keeps — plus, with `subclasses`, for the root of a JOINED hierarchy,
   * each subclass's own columns under the names {@link relatedTable} gives
   * them.
   */
  private relatedColumns(
    RelatedEntity: ClazzType<any>,
    relatedMetadata: { name?: string; columns: ColumnMetadata[] },
    subclasses = true,
    relation?: RelationTreeNode,
  ): readonly string[] {
    const columns = this.readColumns(RelatedEntity, relatedMetadata, relation);
    if (!subclasses || !isJoinedPolymorphicRoot(this.ctx.getInheritanceResolver(), RelatedEntity)) {
      return columns;
    }
    return [
      ...columns,
      ...joinedSubclassColumns(tpcSourceContextOf(this.ctx, this.resolver), RelatedEntity).map(
        (col) => col.alias,
      ),
    ];
  }

  /**
   * Rows of a batched relation read as instances of `RelatedEntity` — the
   * way `find()` on it builds them. The root of a SINGLE_TABLE or JOINED
   * hierarchy is read polymorphically: each row becomes its subclass,
   * holding that class's columns, as a `find(Root)` row does (see
   * {@link polymorphicRowClassifier}). Anything else hydrates as the class.
   */
  private hydrateRelated(RelatedEntity: ClazzType<any>, rows: any[], omit?: readonly string[]): any[] {
    const transformer = ResultTransformerFactory.create();
    const classify = polymorphicRowClassifier(
      { inheritanceResolver: this.ctx.getInheritanceResolver(), resolver: this.resolver },
      RelatedEntity,
    );
    if (!classify) return transformer.toEntities(RelatedEntity, { results: rows } as QueryResult, omit);
    if (omit) rows = rows.map((row) => RelationLoader.withoutAliases(row, omit));
    return rows.map((row) => {
      const { entityClass, row: classRow } = classify(row);
      return transformer.toEntity(entityClass, { results: [classRow] } as QueryResult);
    });
  }

  /**
   * The predicate that keeps a batched read of a SINGLE_TABLE child to its
   * own subtype's rows — the table holds every subtype, and `find(Child)`
   * adds the same predicate. `qualifier` prefixes the column when the
   * statement reads a second table.
   */
  private singleTableScope(RelatedEntity: ClazzType<any>, qualifier?: string): Sql | undefined {
    const sti = this.ctx.getInheritanceResolver().getSingleTableChildDiscriminator(RelatedEntity);
    if (!sti) return undefined;
    const column = qualifier
      ? `${this.ctx.wrap(qualifier)}.${this.ctx.wrap(sti.columnName)}`
      : this.ctx.wrap(sti.columnName);
    return Conditions.equals(column, sti.value);
  }

  /**
   * Runs a batched read over `ids` in slices small enough for the driver's
   * bind-parameter cap (see {@link IN_CHUNK_SIZE}) and merges the row sets.
   * One slice — the common case — is one statement, as before.
   */
  private async queryInChunks<K>(
    ids: K[],
    run: (chunk: K[]) => Promise<QueryResult>,
    /** Parameters each id binds: the columns of its key. */
    width = 1,
  ): Promise<QueryResult> {
    const size = Math.max(
      1,
      Math.floor((IN_CHUNK_SIZE[this.ctx.getDbType() ?? ""] ?? DEFAULT_IN_CHUNK_SIZE) / width),
    );
    if (ids.length <= size) return run(ids);
    const results: any[] = [];
    for (let start = 0; start < ids.length; start += size) {
      const part = await run(ids.slice(start, start + size));
      if (part.results) results.push(...part.results);
    }
    return { results } as QueryResult;
  }

  /**
   * The columns a relation read selects for `RelatedEntity`: the same set
   * `find()` reads for it — every @Column, the join column of each of its
   * own ManyToOne / owning OneToOne relations and its @ComputedColumns — so
   * an entity reached through a relation carries the same properties, and
   * the keys its own nested relations are loaded by.
   */
  private readColumns(
    RelatedEntity: ClazzType<any>,
    relatedMetadata: { name?: string; columns: ColumnMetadata[] },
    relation?: RelationTreeNode,
  ): readonly string[] {
    return this.ctx.getReadColumnNames(
      RelatedEntity,
      {
        name: relatedMetadata.name ?? RelatedEntity.name,
        columns: relatedMetadata.columns,
      },
      relation,
    );
  }

  /** The query options `tree` gives the relation `name`, if any. */
  private static optionsOf(
    tree: RelationTree | undefined,
    name: string,
  ): RelationQueryOptions | undefined {
    return tree?.nodes.get(name)?.options;
  }

  /**
   * How a relation read names a column of `RelatedEntity`: through `ref` —
   * bare, or qualified by the table the statement reads it from. A JOINED
   * root read with its subclass tables (see {@link relatedTable}) holds a
   * column only subclasses declare as `<childTable>_<column>`.
   */
  private relatedColumnRef(
    RelatedEntity: ClazzType<any>,
    subclasses: boolean,
    ref: (column: string) => string,
  ): (column: string) => string {
    if (!subclasses || !isJoinedPolymorphicRoot(this.ctx.getInheritanceResolver(), RelatedEntity)) {
      return ref;
    }
    return joinedRootColumnQualifier(tpcSourceContextOf(this.ctx, this.resolver), RelatedEntity, {
      root: ref,
      child: (_table, _column, alias) => ref(alias),
    });
  }

  /**
   * The relation's own `where`, resolved against the related entity's
   * columns. `table` qualifies the columns when the statement reads a second
   * table (the ManyToMany join table).
   */
  private relationWhere(
    RelatedEntity: ClazzType<any>,
    relatedMetadata: { name?: string; columns: ColumnMetadata[] },
    options: RelationQueryOptions | undefined,
    withDeleted: boolean | undefined,
    source: string,
    qualify: (column: string) => string,
  ): Sql[] {
    if (options?.where === undefined) return [];
    const dialect = this.ctx.getDialect();
    return resolveWhereClause(options.where as any, {
      wrapColumn: (n) => this.ctx.wrap(n),
      qualified: true,
      qualifyColumn: qualify,
      dialect,
      dialectExpression: createDialectExpression(dialect),
      propertyToColumn: this.ctx.buildReadPropertyToColumnMap(relatedMetadata as any),
      relationFilter: new RelationWhereFilterBuilder(this.ctx, this.resolver, withDeleted).hookFor(
        RelatedEntity,
        (column) => `${this.ctx.wrap(source)}.${this.ctx.wrap(column)}`,
      ),
    });
  }

  /**
   * The ORDER BY of a relation read: the relation's `orderBy`, mapped from
   * property names to columns. `qualify` turns a column into the expression
   * the statement reads it by.
   */
  private relationOrder(
    relatedMetadata: { columns: ColumnMetadata[] },
    options: RelationQueryOptions | undefined,
    qualify: (column: string) => string,
  ): Array<{ column: string; direction: "ASC" | "DESC" }> {
    if (!options?.orderBy) return [];
    const propToCol = this.ctx.buildReadPropertyToColumnMap(relatedMetadata as any);
    return Object.entries(options.orderBy).map(([property, direction]) => ({
      column: qualify(propToCol.get(property) ?? property),
      direction,
    }));
  }

  /** Whether the relation pages each parent's rows. */
  private static pagesRows(options: RelationQueryOptions | undefined): boolean {
    return options?.take !== undefined || (options?.skip ?? 0) > 0;
  }

  /**
   * `ROW_NUMBER() OVER (PARTITION BY <parent key> ORDER BY ...)` — ranks the
   * related rows within each parent in the relation's order, the related
   * primary key — every column of it — breaking ties (and ordering alone
   * when no `orderBy` is set), so a page of each parent's rows is stable.
   */
  private rowNumberColumn(
    relationName: string,
    partitionBy: string,
    order: Array<{ column: string; direction: "ASC" | "DESC" }>,
    tiebreakers: readonly string[],
  ): string {
    const capabilities = this.ctx.getDriver()?.getCapabilities?.();
    if (capabilities && capabilities.supportsWindowFunctions === false) {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `"take" / "skip" on relation "${relationName}" need window functions, which this database version does not support.`,
        "Use MySQL 8.0+, MariaDB 10.2+ or SQLite 3.25+, or drop take/skip and slice each parent's rows in code.",
      );
    }
    const orderSql = [...order, ...tiebreakers.map((column) => ({ column, direction: "ASC" as const }))]
      .map((entry) => `${entry.column} ${entry.direction}`)
      .join(", ");
    return `ROW_NUMBER() OVER (PARTITION BY ${partitionBy} ORDER BY ${orderSql}) AS ${this.ctx.wrap(ROW_NUMBER_ALIAS)}`;
  }

  /**
   * Keeps the rows of each parent's page from a statement that selected
   * {@link rowNumberColumn}, ordered by parent then rank so grouping keeps
   * the relation's order.
   */
  private pageEachParent(
    inner: Sql,
    parentKeyAliases: string | readonly string[],
    options: RelationQueryOptions,
  ): Sql {
    const rn = raw(`${this.ctx.wrap(PAGED_ALIAS)}.${this.ctx.wrap(ROW_NUMBER_ALIAS)}`);
    const skip = options.skip ?? 0;
    const upper = options.take !== undefined ? sql` AND ${rn} <= ${skip + options.take}` : sql``;
    const byParent = (typeof parentKeyAliases === "string" ? [parentKeyAliases] : parentKeyAliases)
      .map((alias) => `${this.ctx.wrap(PAGED_ALIAS)}.${this.ctx.wrap(alias)}`)
      .join(", ");
    return sql`SELECT * FROM (${inner}) AS ${raw(this.ctx.wrap(PAGED_ALIAS))} WHERE ${rn} > ${skip}${upper} ORDER BY ${raw(byParent)}, ${rn}`;
  }

  /**
   * The key a row is matched by, as the loaders group rows: the value
   * itself for a single column, one string for several (see
   * {@link compositeKeyOf}). Undefined when a part is null or undefined.
   */
  private static groupKey(values: readonly unknown[]): unknown {
    if (values.length === 1) return values[0] === null ? undefined : values[0];
    return compositeKeyOf(values);
  }

  /**
   * The rows whose `columns` (wrapped) hold one of `keys`: `column IN (...)`
   * for a single column, `(c1 = ? AND c2 = ?) OR ...` for several.
   */
  private static keyIn(columns: readonly string[], keys: readonly (readonly unknown[])[]): Sql {
    if (columns.length === 1) return Conditions.in(columns[0], keys.map((key) => key[0]));
    if (keys.length === 0) return sql`1 = 0`;
    const branches = keys.map(
      (key) => sql`(${join(columns.map((column, i) => sql`${raw(column)} = ${key[i] as RawValue}`), " AND ")})`,
    );
    return sql`(${join(branches, " OR ")})`;
  }

  /**
   * How the rows of a related entity hold a parent's key: the join columns
   * on the related table and the parent columns they hold, in the same
   * order. `owner` is the relation that declares the join columns; a
   * single-column key holds the parent's primary key unless it references
   * another column, and `fallbackColumn` names it when `owner` is unknown.
   * Undefined when a referenced column is missing.
   */
  private parentLink(
    parentEntity: ClazzType<any>,
    parentColumns: readonly ColumnMetadata[],
    owner: { joinColumn?: string; references?: string; joinColumns?: readonly JoinColumnRef[] } | undefined,
    fallbackColumn: string,
  ): { fkColumns: string[]; parentColumns: ColumnMetadata[] } | undefined {
    if (owner && isCompositeJoin(owner)) {
      const pairs = this.resolver.resolveJoinColumnPairs(owner, parentEntity);
      return pairs && {
        fkColumns: pairs.map((pair) => pair.joinColumn),
        parentColumns: pairs.map((pair) => pair.referenced),
      };
    }
    const key = referencedColumnIn(parentColumns, owner?.references);
    return key && { fkColumns: [owner?.joinColumn ?? fallbackColumn], parentColumns: [key] };
  }

  /** The aliases a batched read selects the join columns under. */
  private static fkAliases(base: string, fkColumns: readonly string[]): string[] {
    return fkColumns.length === 1 ? [base] : fkColumns.map((_, i) => `${base}_${i}`);
  }

  /** A parent's key in `columns`, as {@link groupKey} matches it. */
  private parentKeyOf(parent: EntityRecord, columns: readonly ColumnMetadata[]): unknown {
    return RelationLoader.groupKey(columns.map((col) => this.parentIdOf(parent, col)));
  }

  /**
   * The distinct keys the parents hold in `columns`, each as its values in
   * column order. A key with a null part matches no row and is left out.
   */
  private collectParentKeys(
    parents: EntityRecord[],
    columns: readonly ColumnMetadata[],
  ): unknown[][] {
    const seen = new Set<unknown>();
    const keys: unknown[][] = [];
    for (const parent of parents) {
      const values = columns.map((col) => this.parentIdOf(parent, col));
      const id = RelationLoader.groupKey(values);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      keys.push(values);
    }
    return keys;
  }

  /** A raw row with the loader's bookkeeping aliases removed, ready to hydrate. */
  private static withoutAliases(row: Record<string, unknown>, aliases: readonly string[]): Record<string, unknown> {
    const copy = { ...row };
    for (const alias of aliases) delete copy[alias];
    return copy;
  }

  /**
   * Reads a parent's PK value by property name (falling back to the DB
   * column name for metadata without a propertyKey).
   */
  private parentIdOf(parent: EntityRecord, pk: ColumnMetadata): unknown {
    return parent[pk.propertyKey ?? pk.name];
  }

  /**
   * The OneToMany relations of `entity` that `relations` names — exactly the
   * set {@link loadOneToManyRelations} loads.
   */
  private requestedOneToMany<T>(
    entity: ClazzType<T>,
    relations: readonly string[],
  ): OneToManyMetadata<any>[] {
    return this.resolver
      .resolveOneToManyMetadata(entity)
      .filter((rel) => relations.includes(rel.propertyKey));
  }

  /** The ManyToMany relations (either side) {@link loadManyToManyRelations} loads. */
  private requestedManyToMany<T>(
    entity: ClazzType<T>,
    relations: readonly string[],
  ): ManyToManyMetadata<any>[] {
    return this.resolver
      .resolveManyToManyMetadata(entity)
      .filter((rel) => relations.includes(rel.propertyKey));
  }

  /** The OneToOne relations {@link loadOneToOneRelations} visits, both sides. */
  private requestedOneToOne<T>(
    entity: ClazzType<T>,
    relations: readonly string[],
  ): OneToOneMetadata<any>[] {
    return this.resolver
      .resolveOneToOneMetadata(entity)
      .filter((rel) => relations.includes(rel.propertyKey));
  }

  /**
   * Whether {@link loadOneToOneRelations} matches a OneToOne to its parent by
   * the parent's primary key: the inverse side. The owning side is JOINed by
   * the main read instead.
   */
  private static matchesByParentKey(rel: OneToOneMetadata<unknown>): boolean {
    return !rel.joinColumn && !!rel.inverseSide;
  }

  /**
   * Names of the requested relations the loaders match to each parent by its
   * primary key: every OneToMany, every ManyToMany (either side) and the
   * inverse side of OneToOne.
   */
  relationsMatchedByParentKey<T>(
    entity: ClazzType<T>,
    relations: readonly string[],
  ): string[] {
    const names: string[] = [];
    for (const rel of this.requestedOneToMany(entity, relations)) {
      names.push(rel.propertyKey);
    }
    for (const rel of this.requestedManyToMany(entity, relations)) {
      names.push(rel.propertyKey);
    }
    for (const rel of this.requestedOneToOne(entity, relations)) {
      if (RelationLoader.matchesByParentKey(rel)) names.push(rel.propertyKey);
    }
    return names;
  }

  /**
   * The parent columns the loaders read from every hydrated parent: all
   * primary-key columns when `relations` names a relation matched by the
   * parent key, otherwise none.
   *
   * A read whose `select` leaves one of these out hydrates parents without
   * the key, so each loader would find no parent ids, skip its query and
   * assign `[]` / `null`. The read path adds the missing columns to its
   * SELECT list. This is built on the loaders' own relation selectors so the
   * two cannot disagree about which relations need the key.
   */
  parentKeyColumns<T>(
    entity: ClazzType<T>,
    relations: readonly string[],
  ): ColumnMetadata[] {
    if (this.relationsMatchedByParentKey(entity, relations).length === 0) {
      return [];
    }
    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    if (!parentMetadata) return [];
    const keys = parentMetadata.columns.filter(
      (column: ColumnMetadata) => column.options?.primary,
    );
    // A OneToMany whose owning side references another column matches on
    // that column instead.
    for (const rel of this.requestedOneToMany(entity, relations)) {
      const key = this.resolver.resolveOneToManyParentKey(entity, rel);
      if (key && !keys.includes(key)) keys.push(key);
    }
    return keys;
  }

  /**
   * Collects the distinct non-null PK value of every parent — a nested level
   * can hold the same parent under several grandparents, and binding it
   * twice buys nothing.
   */
  private collectParentIds(
    parents: EntityRecord[],
    pk: ColumnMetadata,
  ): unknown[] {
    const ids = new Set<unknown>();
    for (const parent of parents) {
      const id = this.parentIdOf(parent, pk);
      if (id !== undefined && id !== null) ids.add(id);
    }
    return [...ids];
  }

  /**
   * Loads ManyToOne and owning-side OneToOne relations with one batched
   * query per relation and assigns the target (or null) to each parent.
   *
   * `find()` JOINs these relations into its main statement; a read that
   * cannot JOIN — a keyset cursor page, whose ORDER BY and cursor encoding
   * are bound to the root table's columns — loads them here instead. The
   * result is shaped the same way: the target hydrated as its class, a
   * soft-deleted target as null (unless `withDeleted`), a target outside the
   * caller's tenant as null, and no nested eager fan-out (the JOIN reads one
   * level deep as well).
   *
   * @param manyToOne  ManyToOne relations to load (resolved metadata)
   * @param oneToOne   Owning-side OneToOne relations to load (those with a joinColumn)
   * @param withDeleted When true, include a soft-deleted target.
   */
  async loadToOneRelations<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    manyToOne: ManyToOneMetadata<any>[],
    oneToOne: OneToOneMetadata<any>[],
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
    tree?: RelationTree,
  ): Promise<void> {
    if (manyToOne.length === 0 && oneToOne.length === 0) return;
    const parents = this.toParentRecords(parentResults);
    if (parents.length === 0) return;

    const targets: Array<{
      propertyKey: string;
      /** For each column of the key, the parent properties it may be read from, in order. */
      fkKeys: string[][];
      RelatedEntity: ClazzType<any>;
      /** The target column the join column holds, when not the primary key. */
      references?: string;
      /** For a key over several columns: each join column with the target column it holds. */
      pairs?: JoinColumnPair[];
    }> = [];
    // A key over several columns has no shadow property: a parent carries
    // each column under its @Column property, else under the column name.
    const compositeTarget = (
      propertyKey: string,
      rel: Parameters<RelationMetadataResolver["resolveJoinColumnPairs"]>[0],
      RelatedEntity: ClazzType<any>,
    ) => {
      const pairs = this.resolver.resolveJoinColumnPairs(rel, RelatedEntity);
      if (!pairs) return;
      targets.push({
        propertyKey,
        fkKeys: pairs.map((pair) => [this.resolver.joinColumnProperty(entity, pair.joinColumn)]),
        RelatedEntity,
        pairs,
      });
    };
    for (const rel of manyToOne) {
      if (isCompositeJoin(rel)) {
        compositeTarget(rel.columnName, rel, rel.getMappingEntity() as ClazzType<any>);
        continue;
      }
      const joinColumn = rel.joinColumn ?? rel.columnName;
      // ResultTransformer remaps the FK column onto its shadow property
      // (e.g. author_id -> authorId); a plain @ManyToOne keeps it under
      // the DB column name. Read the shadow first, then the join column.
      const fkShadow = rel.option?.fkProperty ?? `${rel.columnName}Id`;
      targets.push({
        propertyKey: rel.columnName,
        fkKeys: [[fkShadow, joinColumn]],
        RelatedEntity: rel.getMappingEntity() as ClazzType<any>,
        references: rel.references,
      });
    }
    for (const rel of oneToOne) {
      if (!rel.joinColumn) continue;
      if (isCompositeJoin(rel)) {
        compositeTarget(rel.propertyKey, rel, rel.getRelatedEntity() as ClazzType<any>);
        continue;
      }
      const fkShadow = rel.option?.fkProperty ?? `${rel.propertyKey}Id`;
      targets.push({
        propertyKey: rel.propertyKey,
        fkKeys: [[fkShadow, rel.joinColumn]],
        RelatedEntity: rel.getRelatedEntity() as ClazzType<any>,
      });
    }

    for (const target of targets) {
      const { RelatedEntity, propertyKey, fkKeys } = target;
      const relationWithDeleted =
        RelationLoader.optionsOf(tree, propertyKey)?.withDeleted ?? withDeleted;
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) continue;
      // The target columns the join columns hold. Every column of a key over
      // several columns is part of the target's primary key.
      const single = target.pairs ? undefined : referencedColumnIn(relatedMetadata.columns, target.references);
      const relatedKeys = target.pairs ? target.pairs.map((pair) => pair.referenced) : single ? [single] : [];
      if (relatedKeys.length === 0) continue;
      // A referenced column that is not the key may be left out by the
      // relation's `select`, so it is read again under an alias.
      const keyAlias = single && !single.options?.primary ? "__stg_ref_key" : undefined;

      const fkOf = (parent: EntityRecord): unknown[] =>
        fkKeys.map((keys) => {
          for (const key of keys) {
            const value = parent[key];
            if (value !== undefined && value !== null) return value;
          }
          return null;
        });

      // 1. Collect the distinct keys this page references.
      const fkValues = new Map<unknown, unknown[]>();
      for (const parent of parents) {
        const values = fkOf(parent);
        const id = RelationLoader.groupKey(values);
        if (id !== undefined && !fkValues.has(id)) fkValues.set(id, values);
      }
      if (fkValues.size === 0) {
        for (const parent of parents) parent[propertyKey] = null;
        continue;
      }

      // 2. One batched query: WHERE pk IN (...) plus the predicates the
      //    eager JOIN puts in its ON clause.
      const relatedTableName = relatedMetadata.name ?? RelatedEntity.name;
      const executeQuery = (keys: unknown[][]) => async (session: TransactionSessionManager) => {
        const qb = RawQueryBuilderFactory.create();
        const selectCols = this.relatedColumns(
          RelatedEntity,
          relatedMetadata,
          true,
          tree?.nodes.get(propertyKey),
        ).map((name) => this.ctx.wrap(name));
        if (keyAlias) {
          selectCols.push(`${this.ctx.wrap(relatedKeys[0].name)} AS ${this.ctx.wrap(keyAlias)}`);
        }
        const whereConditions: Sql[] = [
          RelationLoader.keyIn(relatedKeys.map((col) => this.ctx.wrap(col.name)), keys),
        ];
        const deletedAtColumn = this.resolver.getDeletedAtColumn(RelatedEntity);
        if (deletedAtColumn && !relationWithDeleted) {
          whereConditions.push(Conditions.isNull(this.ctx.wrap(deletedAtColumn)));
        }
        const subtype = this.singleTableScope(RelatedEntity);
        if (subtype) whereConditions.push(subtype);
        const tenantPredicate = this.ctx.buildTenantWhereClause(RelatedEntity);
        if (tenantPredicate) {
          whereConditions.push(tenantPredicate);
        }
        const { from, alias } = this.relatedTable(RelatedEntity, relatedTableName);
        qb.select(selectCols)
          .from(from, alias)
          .where(whereConditions);

        const resultQuery = qb.build();
        const subQueryStart = Date.now();
        this.ctx.beginTrackQuery();
        const queryResult = (await session.query(resultQuery)) as QueryResult;
        this.ctx.trackQuery(
          relatedTableName,
          resultQuery.text ?? String(resultQuery),
          Date.now() - subQueryStart,
        );
        return queryResult;
      };

      const queryResult = await this.queryInChunks(
        [...fkValues.values()],
        (chunk) => this.ctx.executeInTransaction(executeQuery(chunk), existingSession),
        relatedKeys.length,
      );

      // 3. Index the targets by key, reading it from the raw row so the
      //    lookup key matches the FK value the parent row carries.
      const relatedByPk = new Map<unknown, unknown>();
      const rows = queryResult.results ?? [];
      if (rows.length > 0) {
        const related = this.hydrateRelated(RelatedEntity, rows, keyAlias ? [keyAlias] : undefined);
        for (let i = 0; i < related.length; i++) {
          const key = keyAlias
            ? rows[i][keyAlias]
            : RelationLoader.groupKey(relatedKeys.map((col) => rows[i][col.name]));
          relatedByPk.set(key, related[i]);
        }
      }

      // 4. Assign — a missing, soft-deleted or foreign-tenant target is null.
      for (const parent of parents) {
        const fk = RelationLoader.groupKey(fkOf(parent));
        parent[propertyKey] = fk === undefined ? null : (relatedByPk.get(fk) ?? null);
      }
    }
  }

  /**
   * Reads the `RelatedEntity` rows whose `fkColumn` holds one of `parentIds`
   * — the OneToMany children of each parent, or the inverse-side OneToOne —
   * and groups them, hydrated, by that FK value in read order.
   *
   * Every such read applies the target's soft-delete predicate (unless
   * `withDeleted`), its SINGLE_TABLE subtype and its tenant predicate.
   * `shape` — a collection's `where` / `orderBy` / `take` / `skip` — is
   * applied on top; a single-valued relation has none.
   *
   * The FK may be declared via @RelationColumn only (no backing @Column), so
   * it is not guaranteed to be among the selected columns. It is selected
   * again under `fkAliases` and read from the RAW row — the hydrated entity is
   * keyed by property names, not DB column names.
   *
   * A key over several columns lists each of its columns in `fkColumns`,
   * with one alias each, and `parentKeys` holds each parent's values in the
   * same order. The groups are keyed by {@link groupKey}.
   */
  private async loadChildrenByFk(
    read: {
      relationName: string;
      RelatedEntity: ClazzType<any>;
      relatedMetadata: { name?: string; columns: ColumnMetadata[] };
      fkColumns: readonly string[];
      fkAliases: readonly string[];
      shape: RelationQueryOptions | undefined;
      withDeleted: boolean | undefined;
      /** The relation's node, whose `select` narrows the columns read. */
      node: RelationTreeNode | undefined;
    },
    parentKeys: unknown[][],
    existingSession?: TransactionSessionManager,
  ): Promise<Map<unknown, any[]>> {
    const { RelatedEntity, relatedMetadata, fkColumns, fkAliases, shape, withDeleted } = read;
    const relatedTableName = relatedMetadata.name ?? RelatedEntity.name;
    const source = this.relatedRowSource(RelatedEntity, relatedMetadata, true, read.node);
    const wrappedFks = fkColumns.map((column) => this.ctx.wrap(column));

    const executeQuery = (keys: unknown[][]) => async (session: TransactionSessionManager) => {
      const qb = RawQueryBuilderFactory.create();
      const selectCols = [...source.columns];
      wrappedFks.forEach((column, i) => {
        selectCols.push(`${column} AS ${this.ctx.wrap(fkAliases[i])}`);
      });
      const qualify = this.relatedColumnRef(RelatedEntity, true, (col) => this.ctx.wrap(col));
      const order = this.relationOrder(relatedMetadata, shape, qualify);
      const paged = RelationLoader.pagesRows(shape);
      if (paged) {
        const relatedKeys = relatedMetadata.columns
          .filter((col: ColumnMetadata) => col.options?.primary)
          .map((col: ColumnMetadata) => this.ctx.wrap(col.name));
        selectCols.push(
          this.rowNumberColumn(
            read.relationName,
            wrappedFks.join(", "),
            order,
            relatedKeys.length > 0 ? relatedKeys : wrappedFks,
          ),
        );
      }

      const whereConditions: Sql[] = [
        RelationLoader.keyIn(wrappedFks, keys),
        ...this.relationWhere(
          RelatedEntity,
          relatedMetadata,
          shape,
          withDeleted,
          source.qualifier,
          qualify,
        ),
      ];

      const deletedAtColumn = this.resolver.getDeletedAtColumn(RelatedEntity);
      if (deletedAtColumn && !withDeleted) {
        whereConditions.push(Conditions.isNull(this.ctx.wrap(deletedAtColumn)));
      }
      const subtype = this.singleTableScope(RelatedEntity);
      if (subtype) whereConditions.push(subtype);

      // Tenant scoping under the "tenant_column" strategy. The batched child
      // query is a bare SELECT with no JOINs, so the predicate is unqualified.
      const tenantPredicate = this.ctx.buildTenantWhereClause(RelatedEntity);
      if (tenantPredicate) {
        whereConditions.push(tenantPredicate);
      }

      qb.select(selectCols)
        .from(source.from, source.alias)
        .where(whereConditions);
      if (!paged && order.length > 0) qb.orderBy(order);

      const resultQuery = paged
        ? this.pageEachParent(qb.build(), fkAliases, shape!)
        : qb.build();
      const subQueryStart = Date.now();
      this.ctx.beginTrackQuery();
      const queryResult = (await session.query(resultQuery)) as QueryResult;
      this.ctx.trackQuery(
        relatedTableName,
        resultQuery.text ?? String(resultQuery),
        Date.now() - subQueryStart,
      );
      return queryResult;
    };

    const queryResult = await this.queryInChunks(
      parentKeys,
      (chunk) => this.ctx.executeInTransaction(executeQuery(chunk), existingSession),
      fkColumns.length,
    );

    const byFk = new Map<unknown, any[]>();
    const rows = queryResult.results ?? [];
    if (rows.length === 0) return byFk;

    // Hydrate without the bookkeeping aliases. The query has no JOINs, so
    // toEntities() is 1:1 and order-preserving with rows — letting us read
    // each child's FK from the raw row by index.
    const children = source.toEntities(rows, [...fkAliases, ROW_NUMBER_ALIAS]);
    for (let i = 0; i < children.length; i++) {
      const fkValue = RelationLoader.groupKey(fkAliases.map((alias) => rows[i][alias]));
      if (fkValue === undefined) continue;
      let group = byFk.get(fkValue);
      if (!group) {
        group = [];
        byFk.set(fkValue, group);
      }
      group.push(children[i]);
    }
    return byFk;
  }

  /**
   * Loads OneToMany relations with a batched query and assigns them to each parent entity.
   * Collects every parent ID, issues a single IN query to fetch all children,
   * and distributes them to each parent based on the FK value.
   *
   * @param entity Parent entity class
   * @param parentResults Parent query result (single entity or array)
   * @param relations Names of the relation fields to load
   * @param existingSession Existing session to reuse (to save connection-pool usage)
   * @param withDeleted When true, include soft-deleted children (skip the
   *        `deletedAt IS NULL` predicate) so relation loads match the top-level
   *        `withDeleted` query.
   */
  async loadOneToManyRelations<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    relations: readonly string[],
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
    tree?: RelationTree,
  ): Promise<void> {
    const oneToManyMeta = this.requestedOneToMany(entity, relations);
    if (oneToManyMeta.length === 0) return;

    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    if (!parentMetadata) return;

    const parents = this.toParentRecords(parentResults);

    for (const rel of oneToManyMeta) {
      const RelatedEntity = rel.getRelatedEntity();
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) continue;

      const manyToOneItems = this.resolver.resolveManyToOneMetadata(RelatedEntity);
      const matchingRelation = manyToOneItems.find(
        (m) => m.columnName === rel.mappedBy,
      );
      // The children's join columns and the parent columns they hold.
      const link = this.parentLink(entity, parentMetadata.columns, matchingRelation, rel.mappedBy);
      if (!link) continue;
      const options = RelationLoader.optionsOf(tree, rel.propertyKey);
      const relationWithDeleted = options?.withDeleted ?? withDeleted;

      // 1. Collect every parent key (skipping null/undefined)
      const parentIds = this.collectParentKeys(parents, link.parentColumns);

      if (parentIds.length === 0 || options?.take === 0) {
        for (const parent of parents) {
          parent[rel.propertyKey] = [];
        }
        continue;
      }

      // 2. One batched query, grouped by the FK value
      const childrenByParentId = await this.loadChildrenByFk(
        {
          relationName: rel.propertyKey,
          RelatedEntity,
          relatedMetadata,
          fkColumns: link.fkColumns,
          fkAliases: RelationLoader.fkAliases("__stg_o2m_fk", link.fkColumns),
          shape: options,
          withDeleted: relationWithDeleted,
          node: tree?.nodes.get(rel.propertyKey),
        },
        parentIds,
        existingSession,
      );

      // 3. Assign the matching child array to each parent
      for (const parent of parents) {
        const parentId = this.parentKeyOf(parent, link.parentColumns);
        parent[rel.propertyKey] = (parentId !== undefined && childrenByParentId.get(parentId)) || [];
      }
    }
  }

  /**
   * Loads ManyToMany relations with a batched query and assigns them to each parent entity.
   *
   * Fetches the target entities by JOIN-ing the join table:
   * SELECT target.*, join_table.joinColumn AS __m2m_fk
   * FROM target
   * INNER JOIN join_table ON target.pk = join_table.inverseJoinColumn
   * WHERE join_table.joinColumn IN (:parentId1, :parentId2, ...)
   *
   * @param existingSession Existing session to reuse (to save connection-pool usage)
   * @param withDeleted When true, include soft-deleted targets (skip the
   *        `deletedAt IS NULL` predicate).
   */
  async loadManyToManyRelations<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    relations: readonly string[],
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
    tree?: RelationTree,
  ): Promise<void> {
    const manyToManyMeta = this.requestedManyToMany(entity, relations);
    if (manyToManyMeta.length === 0) return;

    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    if (!parentMetadata) return;

    const pk = parentMetadata.columns.find(
      (column: ColumnMetadata) => column.options?.primary,
    );
    if (!pk) return;

    const parents = this.toParentRecords(parentResults);

    for (const rel of manyToManyMeta) {
      const joinInfo = this.resolver.resolveManyToManyJoinTable(rel);
      if (!joinInfo) continue;

      const RelatedEntity = rel.getRelatedEntity();
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) continue;

      const relatedPk = relatedMetadata.columns.find(
        (col: any) => col.options?.primary,
      );
      if (!relatedPk) continue;

      const relatedTableName = relatedMetadata.name ?? RelatedEntity.name;
      const options = RelationLoader.optionsOf(tree, rel.propertyKey);
      const relationWithDeleted = options?.withDeleted ?? withDeleted;

      // 1. Collect every parent ID (skipping null/undefined)
      const parentIds = this.collectParentIds(parents, pk);

      if (parentIds.length === 0 || options?.take === 0) {
        for (const parent of parents) {
          parent[rel.propertyKey] = [];
        }
        continue;
      }

      // 2. Batched query: SELECT the joinColumn as well to map parents to children
      const fkAlias = "__m2m_fk";

      const executeQuery = (ids: unknown[]) => async (session: TransactionSessionManager) => {
        const qb = RawQueryBuilderFactory.create();
        const selectCols = this.relatedColumns(
          RelatedEntity,
          relatedMetadata,
          true,
          tree?.nodes.get(rel.propertyKey),
        ).map((name) => `${this.ctx.wrap(relatedTableName)}.${this.ctx.wrap(name)}`);
        const parentKey = `${this.ctx.wrap(joinInfo.joinTableName)}.${this.ctx.wrap(joinInfo.joinColumn)}`;
        selectCols.push(`${parentKey} AS ${this.ctx.wrap(fkAlias)}`);
        const qualify = this.relatedColumnRef(
          RelatedEntity,
          true,
          (col) => `${this.ctx.wrap(relatedTableName)}.${this.ctx.wrap(col)}`,
        );
        const order = this.relationOrder(relatedMetadata, options, qualify);
        const paged = RelationLoader.pagesRows(options);
        if (paged) {
          const relatedKeys = relatedMetadata.columns
            .filter((col: ColumnMetadata) => col.options?.primary)
            .map((col: ColumnMetadata) => qualify(col.name));
          selectCols.push(
            this.rowNumberColumn(rel.propertyKey, parentKey, order, relatedKeys),
          );
        }

        const joinCondition = sql`${raw(this.ctx.wrap(relatedTableName))}.${raw(this.ctx.wrap(relatedPk.name))} = ${raw(this.ctx.wrap(joinInfo.joinTableName))}.${raw(this.ctx.wrap(joinInfo.inverseJoinColumn))}`;

        const whereConditions: Sql[] = [
          Conditions.in(parentKey, ids),
          ...this.relationWhere(
            RelatedEntity,
            relatedMetadata,
            options,
            relationWithDeleted,
            relatedTableName,
            qualify,
          ),
        ];

        // Soft-delete scoping for the target entity. Qualify by the related
        // table name because the query JOINs a second table (the join table) —
        // an unqualified predicate would be ambiguous.
        const deletedAtColumn = this.resolver.getDeletedAtColumn(RelatedEntity);
        if (deletedAtColumn && !relationWithDeleted) {
          whereConditions.push(
            Conditions.isNull(
              `${this.ctx.wrap(relatedTableName)}.${this.ctx.wrap(deletedAtColumn)}`,
            ),
          );
        }
        const subtype = this.singleTableScope(RelatedEntity, relatedTableName);
        if (subtype) whereConditions.push(subtype);

        // Tenant scoping for the related entity. Qualify by the related table
        // name because the query JOINs a second table (the join table) — an
        // unqualified predicate would be ambiguous.
        const tenantPredicate = this.ctx.buildTenantWhereClause(
          RelatedEntity,
          relatedTableName,
        );
        if (tenantPredicate) {
          whereConditions.push(tenantPredicate);
        }

        const { from, alias } = this.relatedTable(RelatedEntity, relatedTableName);
        qb.select(selectCols)
          .from(from, alias)
          .innerJoin(
            this.ctx.wrapTable(joinInfo.joinTableName),
            this.ctx.wrap(joinInfo.joinTableName),
            joinCondition,
          )
          .where(whereConditions);
        if (!paged && order.length > 0) qb.orderBy(order);

        const resultQuery = paged
          ? this.pageEachParent(qb.build(), fkAlias, options!)
          : qb.build();
        const subQueryStart = Date.now();
        this.ctx.beginTrackQuery();
        const queryResult = (await session.query(resultQuery)) as QueryResult;
        this.ctx.trackQuery(
          relatedTableName,
          resultQuery.text ?? String(resultQuery),
          Date.now() - subQueryStart,
        );
        return queryResult;
      };

      const queryResult = await this.queryInChunks(parentIds, (chunk) =>
        this.ctx.executeInTransaction(executeQuery(chunk), existingSession),
      );

      // 3. Group the results into a Map keyed by FK value. The statement
      //    JOINs the join table only for its parent key, so hydration is 1:1
      //    and order-preserving with the rows.
      const childrenByParentId = new Map<any, any[]>();

      if (queryResult.results && queryResult.results.length > 0) {
        const rows = queryResult.results;
        const entities = this.hydrateRelated(RelatedEntity, rows, [fkAlias, ROW_NUMBER_ALIAS]);
        for (let i = 0; i < entities.length; i++) {
          const fkValue = rows[i][fkAlias];
          let group = childrenByParentId.get(fkValue);
          if (!group) {
            group = [];
            childrenByParentId.set(fkValue, group);
          }
          group.push(entities[i]);
        }
      }

      // 4. Assign the matching child array to each parent
      for (const parent of parents) {
        const parentId = this.parentIdOf(parent, pk);
        parent[rel.propertyKey] = childrenByParentId.get(parentId) ?? [];
      }
    }
  }

  /**
   * Loads OneToOne relations with a batched query and assigns them to each parent entity.
   * Loads OneToOne relations that were not handled by the eager JOIN (e.g. inverseSide) via the relations option.
   *
   * For the inverse side, uses a batched IN query to avoid N+1 problems.
   *
   * @param existingSession Existing session to reuse (to save connection-pool usage)
   * @param withDeleted When true, include a soft-deleted counterpart (skip the
   *        `deletedAt IS NULL` predicate).
   */
  async loadOneToOneRelations<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    relations: readonly string[],
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
    tree?: RelationTree,
  ): Promise<void> {
    const oneToOneMeta = this.requestedOneToOne(entity, relations);
    if (oneToOneMeta.length === 0) return;

    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    if (!parentMetadata) return;

    const pk = parentMetadata.columns.find(
      (column: ColumnMetadata) => column.options?.primary,
    );
    if (!pk) return;

    const parents = this.toParentRecords(parentResults);

    for (const rel of oneToOneMeta) {
      // The owning side is already mapped by the eager JOIN + transformNested → skip
      if (rel.joinColumn) {
        continue;
      }

      const RelatedEntity = rel.getRelatedEntity();
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) continue;

      const relatedPk = relatedMetadata.columns.find(
        (col: any) => col.options?.primary,
      );
      if (!relatedPk) continue;

      if (RelationLoader.matchesByParentKey(rel)) {
        // Inverse side: search for the parent PK via the other side's joinColumn (batched)
        const relatedOneToOne = this.resolver.resolveOneToOneMetadata(RelatedEntity);
        const ownerRel = relatedOneToOne.find(
          (r) => r.propertyKey === rel.inverseSide && r.joinColumn,
        );

        const link = ownerRel?.joinColumn
          ? this.parentLink(entity, parentMetadata.columns, ownerRel, ownerRel.joinColumn)
          : undefined;
        if (!link) {
          for (const parent of parents) {
            parent[rel.propertyKey] = null;
          }
          continue;
        }

        // 1. Collect every parent key (skipping null/undefined)
        const parentIds = this.collectParentKeys(parents, link.parentColumns);

        if (parentIds.length === 0) {
          for (const parent of parents) {
            parent[rel.propertyKey] = null;
          }
          continue;
        }

        // 2. One batched query, grouped by the FK value
        const relatedByParentId = await this.loadChildrenByFk(
          {
            relationName: rel.propertyKey,
            RelatedEntity,
            relatedMetadata,
            fkColumns: link.fkColumns,
            fkAliases: RelationLoader.fkAliases("__stg_o2o_fk", link.fkColumns),
            shape: undefined,
            withDeleted:
              RelationLoader.optionsOf(tree, rel.propertyKey)?.withDeleted ?? withDeleted,
            node: tree?.nodes.get(rel.propertyKey),
          },
          parentIds,
          existingSession,
        );

        // 3. Assign the matching related entity to each parent — the last row
        //    read for a parent when the FK is not unique
        for (const parent of parents) {
          const parentId = this.parentKeyOf(parent, link.parentColumns);
          const group = parentId === undefined ? undefined : relatedByParentId.get(parentId);
          parent[rel.propertyKey] = group ? group[group.length - 1] : null;
          if (group && group.length > 1) {
            this.warnSharedOwner(entity, rel.propertyKey, RelatedEntity, link.fkColumns.join(", "));
          }
        }
      } else {
        for (const parent of parents) {
          parent[rel.propertyKey] = null;
        }
      }
    }
  }

  /**
   * Warns once per relation when the inverse side of a `@OneToOne` finds
   * more than one owner row for a parent. The relation takes the last row
   * read, which is not a choice the caller made. The owner's unique index
   * prevents this; a table created without it (`unique: false`, or before
   * the index existed) can hold such rows.
   */
  private warnSharedOwner(
    entity: ClazzType<any>,
    propertyKey: string,
    owner: ClazzType<any>,
    fkColumn: string,
  ): void {
    const key = `${entity.name}.${propertyKey}`;
    if (this.sharedOwnerWarned.has(key)) return;
    this.sharedOwnerWarned.add(key);
    this.ctx.getLogger().warn(
      `${key} is a @OneToOne, but more than one ${owner.name} row has the same ${fkColumn}; ` +
        `the relation holds the last one read. Remove the duplicates; the unique index on ${fkColumn} then keeps them out. ` +
        `Warned once per relation.`,
    );
  }

  /**
   * Loads the relations nested under the ones a read already attached.
   *
   * The read itself attaches the top level of `tree` — JOINed or batched,
   * as it always has. For every node that asks for more, the related
   * entities it attached are collected across all parents and their own
   * relations loaded the batched way: one query per relation per level,
   * whatever the number of parents, then the next level down.
   *
   * Nested levels follow the read's `withDeleted` like the top level does,
   * and each related entity is scoped by its own tenant predicate. They load
   * only the relations asked for — `eager: true` applies to the entity a read
   * queries, not to every entity it reaches.
   */
  async loadNestedRelations<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    tree: RelationTree | undefined,
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
  ): Promise<void> {
    if (!tree) return;
    const parents = this.toParentRecords(parentResults);
    if (parents.length === 0) return;

    for (const node of tree.nodes.values()) {
      const children = node.children;
      const hasChildren = !!children && children.names.length > 0;
      const counts = node.options?.withCount;
      if (!hasChildren && !counts) continue;
      const target = relationTargetOf(entity, node.name, this.resolver);
      if (!target) continue;
      const related = RelationLoader.collectRelated(parents, node.name);
      if (related.length === 0) continue;
      if (hasChildren) {
        await this.loadRelationLevel(target, related, children!, existingSession, withDeleted);
      }
      if (counts) {
        await this.loadRelationCounts(target, related, counts, existingSession, withDeleted);
      }
    }
  }

  /**
   * Writes the count of each requested relation's rows to every parent —
   * one batched `GROUP BY` statement per count, whatever the number of
   * parents, and 0 for a parent with no related rows.
   *
   * The rows counted are the ones loading the relation would attach: the
   * count's own `where`, soft-deleted rows left out unless the count's or
   * the read's `withDeleted` says otherwise, the related entity's tenant
   * scope, and the subtype of a single-table child.
   */
  async loadRelationCounts<T>(
    entity: ClazzType<T>,
    parentResults: T | T[],
    counts: readonly RelationCountSpec[],
    existingSession?: TransactionSessionManager,
    withDeleted?: boolean,
  ): Promise<void> {
    if (counts.length === 0) return;
    const parents = this.toParentRecords(parentResults);
    if (parents.length === 0) return;

    const parentMetadata = this.resolver.resolveEntityMetadata(entity);
    const primary = parentMetadata?.columns.find(
      (column: ColumnMetadata) => column.options?.primary,
    );
    if (!primary) return;

    for (const spec of counts) {
      // A OneToMany is counted by the parent columns its rows reference.
      const o2m = this.resolver
        .resolveOneToManyMetadata(entity)
        .find((rel) => rel.propertyKey === spec.relation);
      const pairs = o2m && this.compositeOwnerPairs(entity, o2m);
      const parentColumns = pairs
        ? pairs.map((pair) => pair.referenced)
        : [(o2m && this.resolver.resolveOneToManyParentKey(entity, o2m)) || primary];
      const parentKeys = this.collectParentKeys(parents, parentColumns);
      const byParent =
        parentKeys.length > 0
          ? await this.countRelated(entity, spec, parentKeys, existingSession, withDeleted)
          : new Map<string, number>();
      for (const parent of parents) {
        const key = RelationLoader.countKey(parentColumns.map((col) => this.parentIdOf(parent, col)));
        parent[spec.property] = key === undefined ? 0 : (byParent.get(key) ?? 0);
      }
    }
  }

  /**
   * For a OneToMany whose rows hold a key over several columns: each of the
   * join columns with the column of `entity` it holds. Undefined otherwise.
   */
  private compositeOwnerPairs(entity: ClazzType<any>, o2m: OneToManyMetadata<any>): JoinColumnPair[] | undefined {
    const owner = this.resolver
      .resolveManyToOneMetadata(o2m.getRelatedEntity())
      .find((m) => m.columnName === o2m.mappedBy);
    return owner && isCompositeJoin(owner) ? this.resolver.resolveJoinColumnPairs(owner, entity) : undefined;
  }

  /**
   * The string form a count is matched to its parent by: a driver may hand
   * the grouped key back as a string (a PostgreSQL bigint) where the
   * hydrated parent holds a number. Undefined when a part is null.
   */
  private static countKey(values: readonly unknown[]): string | undefined {
    if (values.some((value) => value === undefined || value === null)) return undefined;
    if (values.length === 1) return String(values[0]);
    return compositeKeyOf(values.map((value) => String(value)));
  }

  /** Counts the related rows of `spec.relation` per parent key, keyed by {@link countKey}. */
  private async countRelated(
    entity: ClazzType<any>,
    spec: RelationCountSpec,
    parentKeys: unknown[][],
    existingSession: TransactionSessionManager | undefined,
    withDeleted: boolean | undefined,
  ): Promise<Map<string, number>> {
    const statement = this.countStatement(entity, spec, withDeleted);
    const byParent = new Map<string, number>();
    if (!statement) return byParent;

    const queryResult = await this.queryInChunks(
      parentKeys,
      (chunk) =>
        this.ctx.executeInTransaction(async (session) => {
          const query = statement.build(chunk);
          const start = Date.now();
          this.ctx.beginTrackQuery();
          const result = (await session.query(query)) as QueryResult;
          this.ctx.trackQuery(statement.table, query.text ?? String(query), Date.now() - start);
          return result;
        }, existingSession),
      statement.keyAliases.length,
    );
    for (const row of queryResult.results ?? []) {
      const key = RelationLoader.countKey(statement.keyAliases.map((alias) => row[alias]));
      if (key === undefined) continue;
      byParent.set(key, Number(row[COUNT_ALIAS]));
    }
    return byParent;
  }

  /**
   * The batched statement counting `spec.relation` for a slice of parent
   * keys, built from the same source and predicates as the loaders above:
   *
   * - OneToMany: the related rows grouped by their foreign key;
   * - ManyToMany: the related rows joined to the join table, grouped by its
   *   owner column.
   */
  private countStatement(
    entity: ClazzType<any>,
    spec: RelationCountSpec,
    withDeleted: boolean | undefined,
  ): { table: string; keyAliases: string[]; build: (keys: unknown[][]) => Sql } | undefined {
    const options: RelationQueryOptions | undefined =
      spec.where !== undefined ? { where: spec.where } : undefined;
    const countWithDeleted = spec.withDeleted ?? withDeleted;
    const count = `COUNT(*) AS ${this.ctx.wrap(COUNT_ALIAS)}`;

    const o2m = this.resolver
      .resolveOneToManyMetadata(entity)
      .find((rel) => rel.propertyKey === spec.relation);
    if (o2m) {
      const RelatedEntity = o2m.getRelatedEntity();
      const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
      if (!relatedMetadata) return undefined;
      const owner = this.resolver
        .resolveManyToOneMetadata(RelatedEntity)
        .find((m) => m.columnName === o2m.mappedBy);
      const pairs = this.compositeOwnerPairs(entity, o2m);
      const fks = (pairs ? pairs.map((pair) => pair.joinColumn) : [owner?.joinColumn ?? o2m.mappedBy]).map(
        (column) => this.ctx.wrap(column),
      );
      const keyAliases = RelationLoader.fkAliases(COUNT_KEY_ALIAS, fks);
      // Subclass tables are read only for a where that may name their columns.
      const subclasses = options !== undefined;
      const source = this.relatedRowSource(RelatedEntity, relatedMetadata, subclasses);
      const qualify = this.relatedColumnRef(RelatedEntity, subclasses, (col) => this.ctx.wrap(col));
      const table = relatedMetadata.name ?? RelatedEntity.name;

      return {
        table,
        keyAliases,
        build: (keys) => {
          const where: Sql[] = [
            RelationLoader.keyIn(fks, keys),
            ...this.relationWhere(RelatedEntity, relatedMetadata, options, countWithDeleted, source.qualifier, qualify),
          ];
          const deletedAt = this.resolver.getDeletedAtColumn(RelatedEntity);
          if (deletedAt && !countWithDeleted) where.push(Conditions.isNull(this.ctx.wrap(deletedAt)));
          const subtype = this.singleTableScope(RelatedEntity);
          if (subtype) where.push(subtype);
          const tenant = this.ctx.buildTenantWhereClause(RelatedEntity);
          if (tenant) where.push(tenant);
          return RawQueryBuilderFactory.create()
            .select([...fks.map((fk, i) => `${fk} AS ${this.ctx.wrap(keyAliases[i])}`), count])
            .from(source.from, source.alias)
            .where(where)
            .groupBy(fks)
            .build();
        },
      };
    }

    const m2m = this.resolver
      .resolveManyToManyMetadata(entity)
      .find((rel) => rel.propertyKey === spec.relation);
    const joinInfo = m2m ? this.resolver.resolveManyToManyJoinTable(m2m) : undefined;
    if (!m2m || !joinInfo) return undefined;
    const RelatedEntity = m2m.getRelatedEntity();
    const relatedMetadata = this.resolver.resolveEntityMetadata(RelatedEntity);
    const relatedPk = relatedMetadata?.columns.find((col: ColumnMetadata) => col.options?.primary);
    if (!relatedMetadata || !relatedPk) return undefined;
    const table = relatedMetadata.name ?? RelatedEntity.name;
    const related = this.ctx.wrap(table);
    const joinTable = this.ctx.wrap(joinInfo.joinTableName);
    const parentKey = `${joinTable}.${this.ctx.wrap(joinInfo.joinColumn)}`;
    // Subclass tables are read only for a where that may name their columns.
    const subclasses = options !== undefined;
    const { from, alias } = this.relatedTable(RelatedEntity, table, subclasses);
    const qualify = this.relatedColumnRef(
      RelatedEntity,
      subclasses,
      (col) => `${related}.${this.ctx.wrap(col)}`,
    );

    return {
      table,
      keyAliases: [COUNT_KEY_ALIAS],
      build: (keys) => {
        const where: Sql[] = [
          Conditions.in(parentKey, keys.map((key) => key[0])),
          ...this.relationWhere(RelatedEntity, relatedMetadata, options, countWithDeleted, table, qualify),
        ];
        const deletedAt = this.resolver.getDeletedAtColumn(RelatedEntity);
        if (deletedAt && !countWithDeleted) {
          where.push(Conditions.isNull(`${related}.${this.ctx.wrap(deletedAt)}`));
        }
        const subtype = this.singleTableScope(RelatedEntity, table);
        if (subtype) where.push(subtype);
        const tenant = this.ctx.buildTenantWhereClause(RelatedEntity, table);
        if (tenant) where.push(tenant);
        return RawQueryBuilderFactory.create()
          .select([`${parentKey} AS ${this.ctx.wrap(COUNT_KEY_ALIAS)}`, count])
          .from(from, alias)
          .innerJoin(
            this.ctx.wrapTable(joinInfo.joinTableName),
            joinTable,
            sql`${raw(related)}.${raw(this.ctx.wrap(relatedPk.name))} = ${raw(joinTable)}.${raw(this.ctx.wrap(joinInfo.inverseJoinColumn))}`,
          )
          .where(where)
          .groupBy([parentKey])
          .build();
      },
    };
  }

  /**
   * Loads one level of `tree` onto `instances` of `entity`, then the levels
   * below it.
   */
  private async loadRelationLevel(
    entity: ClazzType<any>,
    instances: EntityRecord[],
    tree: RelationTree,
    existingSession: TransactionSessionManager | undefined,
    withDeleted: boolean | undefined,
  ): Promise<void> {
    const names = tree.names;
    const manyToOne = this.resolver
      .resolveManyToOneMetadata(entity)
      .filter((rel) => names.includes(rel.columnName));
    const owningOneToOne = this.resolver
      .resolveOneToOneMetadata(entity)
      .filter((rel) => !!rel.joinColumn && names.includes(rel.propertyKey));

    await this.loadToOneRelations(entity, instances, manyToOne, owningOneToOne, existingSession, withDeleted, tree);
    await this.loadOneToManyRelations(entity, instances, names, existingSession, withDeleted, tree);
    await this.loadManyToManyRelations(entity, instances, names, existingSession, withDeleted, tree);
    await this.loadOneToOneRelations(entity, instances, names, existingSession, withDeleted, tree);
    await this.loadNestedRelations(entity, instances, tree, existingSession, withDeleted);
  }

  /**
   * Every distinct entity the parents hold under `property` — the elements
   * of a collection relation, the value of a single-valued one.
   */
  private static collectRelated(parents: EntityRecord[], property: string): EntityRecord[] {
    const seen = new Set<object>();
    const related: EntityRecord[] = [];
    const add = (value: unknown) => {
      if (value === null || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      related.push(value as EntityRecord);
    };
    for (const parent of parents) {
      const value = parent[property];
      if (Array.isArray(value)) value.forEach(add);
      else add(value);
    }
    return related;
  }
}
