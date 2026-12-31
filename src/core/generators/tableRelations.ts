/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import { ColumnMetadata } from "../../scanner/ColumnScanner";
import type { ManyToOneMetadata } from "../../decorators/ManyToOne";
import type { OneToOneMetadata } from "../../decorators/OneToOne";
import {
  RELATION_COLUMN_TOKEN,
  RelationColumnMetadata,
  relationJoinColumns,
  type JoinColumnRef,
} from "../../decorators/RelationColumn";
import type { CreateTableForeignKey } from "../../dialects/SqlDriver";
import { InheritanceResolver } from "../InheritanceResolver";
import { RelationMetadataResolver, joinColumnPairsIn, pairsInKeyOrder } from "../RelationMetadataResolver";
import type { NamingStrategy } from "./NamingStrategy";
import { joinColumnShape, joinColumnSource, primaryOf } from "./RelatedPkTypeResolver";

/** A relation whose join column a table holds, and the class declaring it. */
export interface TableRelation<R> {
  relation: R;
  declaredBy: ClazzType<any>;
  /** A SINGLE_TABLE child's relation on the shared table: always nullable. */
  shared: boolean;
}

/**
 * A relation of a JOINED child with a join column that the root's table
 * holds (`rootColumns`). A constraint cannot span two tables, so the child's
 * table has none for it, only the other columns of its key.
 */
export interface SplitRelation extends TableRelation<ManyToOneMetadata<any> | OneToOneMetadata<any>> {
  target: ClazzType<any> | undefined;
  rootColumns: ReadonlySet<string>;
}

/** A foreign key of a table, with the entity whose table it references. */
export interface TableForeignKey extends CreateTableForeignKey {
  referencedEntity: ClazzType<any>;
}

/** A join column a relation needs that no entity column declares. */
export interface JoinColumnDef {
  name: string;
  options: { type: any; length?: number; precision?: number; scale?: number; nullable: boolean };
  /** See `EntityColumnDef.holdsOther`. */
  holdsOther?: boolean;
}

/** The column a join column holds, and the primary key of its table: itself for a part of a composite key. */
interface HeldColumn {
  held?: ColumnMetadata;
  key?: ColumnMetadata;
}

const inheritance = new InheritanceResolver();

let sharedResolver: RelationMetadataResolver | undefined;

/** The resolver the DDL-string generators share; they have no EntityManager. */
export function generatorRelationResolver(): RelationMetadataResolver {
  sharedResolver ??= new RelationMetadataResolver();
  return sharedResolver;
}

/**
 * The ManyToOne and OneToOne relations whose join columns live on `entity`'s
 * table, each with the class that declares it. A JOINED child's table holds
 * only the relations the child declares — the root's join columns are on the
 * root's table, and a relation of the child that uses one of them is in
 * `split`. A SINGLE_TABLE root's table also holds every child's
 * (`shared`: nullable whatever the relation says, since a row of one subtype
 * leaves the others' join columns empty).
 */
export function collectTableRelations(
  entity: ClazzType<any>,
  resolver: RelationMetadataResolver,
): {
  manyToOnes: Array<TableRelation<ManyToOneMetadata<any>>>;
  oneToOnes: Array<TableRelation<OneToOneMetadata<any>>>;
  split: SplitRelation[];
} {
  const own = (target: ClazzType<any>, shared: boolean) => ({
    manyToOnes: resolver
      .resolveManyToOneMetadata(target)
      .map((relation) => ({ relation, declaredBy: target, shared })),
    oneToOnes: resolver
      .resolveOneToOneMetadata(target)
      .map((relation) => ({ relation, declaredBy: target, shared })),
    split: [] as SplitRelation[],
  });
  const result = own(entity, false);

  const strategy = inheritance.getStrategy(entity);
  const root = inheritance.getRoot(entity);
  if (!root) return result;
  const rootM2o = new Set(
    resolver.resolveManyToOneMetadata(root).map((r) => r.columnName),
  );
  const rootO2o = new Set(
    resolver.resolveOneToOneMetadata(root).map((r) => r.propertyKey),
  );

  if (strategy === "JOINED" && root !== entity) {
    const rootTable = own(root, false);
    const rootColumns = new Set(
      [...rootTable.manyToOnes, ...rootTable.oneToOnes].flatMap((r) =>
        relationJoinColumns(r.relation).map((c) => c.name),
      ),
    );
    for (const col of resolver.resolveEntityMetadata(root)?.columns ?? []) {
      // Both tables have the key.
      if (col.options?.primary) rootColumns.delete(col.name);
      else rootColumns.add(col.name);
    }
    const isSplit = (relation: ManyToOneMetadata<any> | OneToOneMetadata<any>) =>
      relationJoinColumns(relation).some((c) => rootColumns.has(c.name));
    const manyToOnes = result.manyToOnes.filter((r) => !rootM2o.has(r.relation.columnName));
    const oneToOnes = result.oneToOnes.filter((r) => !rootO2o.has(r.relation.propertyKey));
    return {
      manyToOnes: manyToOnes.filter((r) => !isSplit(r.relation)),
      oneToOnes: oneToOnes.filter((r) => !isSplit(r.relation)),
      split: [
        ...manyToOnes.map((r) => ({ ...r, target: r.relation.getMappingEntity() as ClazzType<any> | undefined })),
        ...oneToOnes.map((r) => ({ ...r, target: r.relation.getRelatedEntity() as ClazzType<any> | undefined })),
      ]
        .filter((r) => isSplit(r.relation))
        .map((r) => ({ ...r, rootColumns })),
    };
  }

  if (strategy === "SINGLE_TABLE" && root === entity) {
    const joinColumns = new Set(
      [...result.manyToOnes, ...result.oneToOnes].flatMap((r) =>
        relationJoinColumns(r.relation).map((c) => c.name),
      ),
    );
    // A child's relation is new when its (first) join column is: siblings
    // that declare the same relation share its columns.
    const isNew = (refs: readonly JoinColumnRef[]) => {
      if (refs.length === 0 || joinColumns.has(refs[0].name)) return false;
      for (const ref of refs) joinColumns.add(ref.name);
      return true;
    };
    for (const child of inheritance.getConcreteEntities(root)) {
      if (child === root) continue;
      const childRelations = own(child, true);
      for (const r of childRelations.manyToOnes) {
        if (!rootM2o.has(r.relation.columnName) && isNew(relationJoinColumns(r.relation))) {
          result.manyToOnes.push(r);
        }
      }
      for (const r of childRelations.oneToOnes) {
        if (!rootO2o.has(r.relation.propertyKey) && isNew(relationJoinColumns(r.relation))) {
          result.oneToOnes.push(r);
        }
      }
    }
  }
  return result;
}

/**
 * Builds a column definition for a join column that has no explicit entity
 * column, typed after the column it references (#284) and nullable unless the
 * relation's `@RelationColumn` says otherwise.
 */
export function buildJoinColumnDef(
  joinColumn: string,
  { held, key }: HeldColumn,
  owningEntity?: ClazzType<any>,
): JoinColumnDef {
  // An explicit @RelationColumn wins over the inferred shape: it
  // is the only place the FK column's own type and NOT NULL live. A key over
  // several columns declares them per column.
  let declared: { type?: RelationColumnMetadata["type"]; nullable?: boolean } | undefined;
  if (owningEntity) {
    const relationColumns = (Reflect.getMetadata(RELATION_COLUMN_TOKEN, owningEntity) ??
      Reflect.getMetadata(RELATION_COLUMN_TOKEN, owningEntity.prototype) ??
      []) as RelationColumnMetadata[];
    for (const rc of relationColumns) {
      declared = rc.columns
        ? rc.columns.find((part) => part.name === joinColumn)
        : (rc.name ?? `${rc.propertyKey}Id`) === joinColumn
          ? rc
          : undefined;
      if (declared) break;
    }
  }

  return {
    name: joinColumn,
    options: {
      ...joinColumnShape(key, held, declared?.type),
      nullable: declared?.nullable ?? true,
    },
    holdsOther: held !== key,
  };
}

/**
 * The key columns a JOINED child's table shares with its root's, in the
 * root's order, which a foreign key on MySQL has to follow. Undefined when
 * either table has no key.
 */
export function joinedKeyColumns(
  child: readonly DeclaredColumn[],
  root: readonly DeclaredColumn[] | undefined,
): string[] | undefined {
  const own = new Set(child.filter((c) => c.options?.primary).map((c) => c.name));
  const key = (root ?? []).filter((c) => c.options?.primary).map((c) => c.name);
  if (key.length === 0 || key.some((name) => !name || !own.has(name))) return undefined;
  return key as string[];
}

interface DeclaredColumn {
  name?: string;
  options?: { primary?: boolean };
}

export interface TableForeignKeyEnv {
  resolver: RelationMetadataResolver;
  namingStrategy: NamingStrategy;
  /** Table name of an entity whose metadata carries none. */
  tableNameOf?: (entity: ClazzType<any>) => string;
  /** PostgreSQL keeps columns apart that differ only in case. */
  dialect?: string;
}

/**
 * The foreign keys of `entity`'s table and the join columns they need that
 * are not among `columns` — the one reading synchronize, the schema diff and
 * migrate:generate all create a table from. They used to read relations
 * separately, so a `joinColumn` option produced a column at boot and none in
 * a generated migration.
 *
 * A relation that opts out of the constraint
 * (`createForeignKeyConstraints: false`) still contributes its column: the
 * value is stored either way. A relation with no resolvable join column or
 * target is skipped here; synchronize reports it when it registers the keys.
 */
export function collectTableForeignKeys(
  entity: ClazzType<any>,
  tableName: string,
  columns: ReadonlyArray<{
    name?: string;
    propertyKey?: string;
    options?: { primary?: boolean };
  }>,
  env: TableForeignKeyEnv,
): { foreignKeys: TableForeignKey[]; extraColumns: JoinColumnDef[] } {
  const { resolver, namingStrategy } = env;
  const tableNameOf = env.tableNameOf ?? ((target: ClazzType<any>) => target.name);
  const foreignKeys: TableForeignKey[] = [];
  const extraColumns: JoinColumnDef[] = [];
  const columnKey = (name: string) => (env.dialect === "postgres" ? name : name.toLowerCase());
  const existingCols = new Set(columns.map((c) => columnKey(c.name ?? c.propertyKey ?? "")));

  const pushJoinColumnIfMissing = (
    joinColumn: string,
    column: HeldColumn,
    { declaredBy, shared }: Omit<TableRelation<unknown>, "relation">,
  ) => {
    const key = columnKey(joinColumn);
    if (existingCols.has(key)) return;
    existingCols.add(key);
    const def = buildJoinColumnDef(joinColumn, column, declaredBy);
    if (shared) def.options.nullable = true;
    extraColumns.push(def);
  };

  const { manyToOnes, oneToOnes, split } = collectTableRelations(entity, resolver);

  // A key over several columns: one constraint over all of them, each
  // column typed after the target column it holds.
  const addCompositeRelation = (
    owned: Omit<TableRelation<unknown>, "relation">,
    joinColumns: readonly JoinColumnRef[],
    referencedEntity: ClazzType<any>,
    option: ManyToOneMetadata<any>["option"] | OneToOneMetadata<any>["option"],
  ) => {
    const referencedMeta = resolver.resolveEntityMetadata(referencedEntity);
    if (!referencedMeta) return;
    const pairs = joinColumnPairsIn(joinColumns, referencedMeta.columns);
    if (!pairs) return;
    for (const pair of pairs) {
      pushJoinColumnIfMissing(pair.joinColumn, { held: pair.referenced, key: pair.referenced }, owned);
    }
    if (option?.createForeignKeyConstraints === false) return;
    const keyPairs = pairsInKeyOrder(pairs, referencedMeta.columns);
    const columnNames = keyPairs.map((pair) => pair.joinColumn);
    const referencedColumns = keyPairs.map((pair) => pair.referenced.name);
    const referencedTable = referencedMeta.name || tableNameOf(referencedEntity);
    foreignKeys.push({
      columnName: columnNames[0],
      referencedTable,
      referencedColumn: referencedColumns[0],
      columnNames,
      referencedColumns,
      referencedEntity,
      // The naming strategy names a key by one column; a key over several
      // passes their names joined.
      constraintName: namingStrategy.foreignKeyName(
        tableName,
        columnNames.join("_"),
        referencedTable,
      ),
      onDelete: option?.onDelete,
      onUpdate: option?.onUpdate,
    });
  };

  const addRelation = (
    owned: Omit<TableRelation<unknown>, "relation">,
    joinColumn: string | undefined,
    referencedEntity: ClazzType<any> | undefined,
    option: ManyToOneMetadata<any>["option"] | OneToOneMetadata<any>["option"],
    references?: string,
    joinColumns?: readonly JoinColumnRef[],
  ) => {
    if (!joinColumn || !referencedEntity) return;
    if (joinColumns && joinColumns.length > 1) {
      addCompositeRelation(owned, joinColumns, referencedEntity, option);
      return;
    }
    const referencedMeta = resolver.resolveEntityMetadata(referencedEntity);
    if (!referencedMeta) return;
    const column = {
      held: joinColumnSource(referencedMeta.columns, references),
      key: primaryOf(referencedMeta.columns),
    };
    if (option?.createForeignKeyConstraints === false) {
      pushJoinColumnIfMissing(joinColumn, column, owned);
      return;
    }
    const referencedColumn =
      references ??
      referencedMeta.columns.find((c: any) => c.options?.primary)?.name;
    if (!referencedColumn) return;
    const referencedTable = referencedMeta.name || tableNameOf(referencedEntity);
    foreignKeys.push({
      columnName: joinColumn,
      referencedTable,
      referencedColumn,
      referencedEntity,
      constraintName: namingStrategy.foreignKeyName(
        tableName,
        joinColumn,
        referencedTable,
      ),
      onDelete: option?.onDelete,
      onUpdate: option?.onUpdate,
    });
    pushJoinColumnIfMissing(joinColumn, column, owned);
  };

  for (const { relation, target, rootColumns, ...owned } of split) {
    const referencedMeta = target && resolver.resolveEntityMetadata(target);
    if (!referencedMeta) continue;
    for (const pair of joinColumnPairsIn(relationJoinColumns(relation), referencedMeta.columns) ?? []) {
      if (rootColumns.has(pair.joinColumn)) continue;
      pushJoinColumnIfMissing(pair.joinColumn, { held: pair.referenced, key: pair.referenced }, owned);
    }
  }
  for (const owned of manyToOnes) {
    const rel = owned.relation;
    addRelation(
      owned,
      rel.joinColumn,
      rel.getMappingEntity() as ClazzType<any> | undefined,
      rel.option,
      rel.references,
      rel.joinColumns,
    );
  }

  // OneToOne: only the owning side has a join column.
  for (const owned of oneToOnes) {
    const rel = owned.relation;
    addRelation(
      owned,
      rel.joinColumn,
      rel.getRelatedEntity() as ClazzType<any> | undefined,
      rel.option,
      undefined,
      rel.joinColumns,
    );
  }

  // TPT (JOINED) child: PK references the root table's PK, in its order.
  if (
    inheritance.isChildEntity(entity) &&
    inheritance.getStrategy(entity) === "JOINED"
  ) {
    const root = inheritance.getRoot(entity);
    const rootMeta = root ? resolver.resolveEntityMetadata(root) : undefined;
    const key = joinedKeyColumns(columns, rootMeta?.columns);
    if (root && key && rootMeta?.name) {
      foreignKeys.push({
        columnName: key[0],
        referencedTable: rootMeta.name,
        referencedColumn: key[0],
        ...(key.length > 1 ? { columnNames: key, referencedColumns: key } : {}),
        referencedEntity: root,
        constraintName: namingStrategy.foreignKeyName(
          tableName,
          key.join("_"),
          rootMeta.name,
        ),
      });
    }
  }

  return { foreignKeys, extraColumns };
}
