import { mergeEnumValues } from "./enumValueChange";
import { ClazzType } from "../../utils";
import { cachedClassMetadata } from "../cachedClassMetadata";
import { COLUMN_TOKEN, ColumnOption, ColumnType } from "../../decorators/Column";
import { ColumnMetadata } from "../../scanner/ColumnScanner";
import {
  RELATION_COLUMN_TOKEN,
  RelationColumnMetadata,
  relationJoinColumns,
} from "../../decorators/RelationColumn";
import {
  COMPUTED_COLUMN_TOKEN,
  ComputedColumnMetadata,
} from "../../decorators/ComputedColumn";
import {
  inferJoinColumnShape,
  inferRelatedColumn,
} from "./RelatedPkTypeResolver";
import { InheritanceResolver } from "../InheritanceResolver";
import { DefaultNamingStrategy } from "./NamingStrategy";
import {
  collectTableForeignKeys,
  collectTableRelations,
  generatorRelationResolver,
} from "./tableRelations";

/** A column the schema generators render: its DB name plus its resolved options. */
export interface EntityColumnDef {
  name: string;
  options: ColumnOption;
  /** A join column that holds another column than the primary key of its target. */
  holdsOther?: boolean;
}

/**
 * Collects the columns an entity declares, in DDL order.
 *
 * `@Column` metadata first, then the `@RelationColumn` FK shadows that have no
 * `@Column` of their own (their type and size are inferred from the column of
 * the related entity they hold).
 *
 * SchemaGenerator (migrate:generate CREATE TABLE) and SchemaDiff (runtime
 * synchronize) both read the entity through this one function — they used to
 * carry byte-identical copies, so a fix to one silently skipped the other.
 */
export function collectEntityColumns<T>(
  entity: ClazzType<T>,
): EntityColumnDef[] {
  const columns = (Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ??
    []) as ColumnMetadata[];
  const result: EntityColumnDef[] = columns.map((col) => ({
    name: col.name ?? "unknown",
    options: (col.options ?? {
      type: "varchar" as ColumnType,
      length: 255,
      nullable: false,
    }) as ColumnOption,
  }));

  const relationColumns: RelationColumnMetadata[] =
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity) ??
    Reflect.getMetadata(RELATION_COLUMN_TOKEN, entity.prototype) ??
    [];
  const existingNames = new Set(result.map((c) => c.name));

  for (const rc of relationColumns) {
    if (rc.columns) {
      // A key over several columns: each column takes the type and length
      // of the column it references unless it declares a type.
      for (const part of rc.columns) {
        if (existingNames.has(part.name)) continue;
        existingNames.add(part.name);
        const referenced = inferRelatedColumn(entity, rc.propertyKey, part.referencedColumn);
        result.push({
          name: part.name,
          options: {
            type: part.type ?? (referenced?.options?.type as ColumnType | undefined) ?? "int",
            length: referenced?.options?.length,
            nullable: part.nullable ?? true,
          } as ColumnOption,
        });
      }
      continue;
    }
    const fkName = rc.name ?? `${rc.propertyKey}Id`;
    if (existingNames.has(fkName)) continue; // @Column already declared it

    const { holdsOther, ...shape } = inferJoinColumnShape(entity, rc);
    result.push({
      name: fkName,
      options: { ...shape, nullable: rc.nullable ?? true } as ColumnOption,
      holdsOther,
    });
  }

  return result;
}

const inheritance = new InheritanceResolver();

/**
 * The entity whose table holds `entity`'s rows: the root for a SINGLE_TABLE
 * child, which has no table of its own, and the entity itself otherwise.
 */
export function tableOwnerEntity<T>(entity: ClazzType<T>): ClazzType<any> {
  if (
    inheritance.getStrategy(entity) === "SINGLE_TABLE" &&
    inheritance.isChildEntity(entity)
  ) {
    return inheritance.getRoot(entity) ?? entity;
  }
  return entity;
}

/**
 * Collects the columns of the table `entity` owns, in DDL order — the layout
 * synchronize creates, which in an inheritance hierarchy is not the entity's
 * own column list (see {@link collectEntityColumns}):
 *
 * - SINGLE_TABLE root: its columns, the discriminator, then every child's
 *   columns, nullable since a row leaves its siblings' columns empty.
 * - SINGLE_TABLE child: its root's table (see {@link tableOwnerEntity}).
 * - JOINED root: its columns and the discriminator.
 * - JOINED child: the primary key and the columns the child declares; the
 *   inherited ones live on the root's table.
 * - TABLE_PER_CLASS and no hierarchy: the entity's columns.
 *
 * Then the join columns of the table's relations that none of the above
 * declares — a `joinColumn` option names a column no `@Column` or
 * `@RelationColumn` carries.
 *
 * The schema diff and migrate:generate read tables through this, so they
 * compare and create what the hierarchy stores rather than a table that
 * would drop its discriminator, copy the root's columns into a child's, or
 * leave out a foreign key column.
 */
export function collectTableColumns<T>(
  entity: ClazzType<T>,
  dialect?: string,
): EntityColumnDef[] {
  const columns = collectDeclaredTableColumns(entity, dialect);
  // Any naming strategy will do: only the join columns are read here, and
  // their names come from the relations, not from the strategy.
  const { extraColumns } = collectTableForeignKeys(
    tableOwnerEntity(entity),
    "",
    columns,
    {
      resolver: generatorRelationResolver(),
      namingStrategy: JOIN_COLUMN_NAMING,
      dialect,
    },
  );
  return [
    ...columns,
    ...extraColumns.map((col) => ({
      name: col.name,
      options: col.options as ColumnOption,
      holdsOther: col.holdsOther,
    })),
  ];
}

const JOIN_COLUMN_NAMING = new DefaultNamingStrategy();

/** The table's columns that `@Column` and `@RelationColumn` declare. */
function collectDeclaredTableColumns<T>(
  entity: ClazzType<T>,
  dialect?: string,
): EntityColumnDef[] {
  const owner = tableOwnerEntity(entity);
  const strategy = inheritance.getStrategy(owner);
  const columns = collectEntityColumns(owner);
  if (strategy !== "SINGLE_TABLE" && strategy !== "JOINED") return columns;

  if (inheritance.isChildEntity(owner)) {
    const root = inheritance.getRoot(owner);
    if (!root) return columns;
    const inherited = new Set(collectEntityColumns(root).map((c) => c.name));
    const { manyToOnes, oneToOnes } = collectTableRelations(root, generatorRelationResolver());
    for (const { relation } of [...manyToOnes, ...oneToOnes]) {
      for (const ref of relationJoinColumns(relation)) inherited.add(ref.name);
    }
    const discriminator = inheritance.getDiscriminatorColumn(owner);
    if (discriminator) inherited.add(discriminator.name);
    return columns.filter((c) => c.options.primary || !inherited.has(c.name));
  }

  const names = new Set(columns.map((c) => c.name));
  const discriminator = inheritance.getDiscriminatorColumn(owner);
  if (discriminator && !names.has(discriminator.name)) {
    names.add(discriminator.name);
    columns.push({
      name: discriminator.name,
      options: {
        type: discriminator.type,
        length: discriminator.length,
        nullable: false,
      },
    });
  }
  if (strategy === "SINGLE_TABLE") {
    for (const child of inheritance.getConcreteEntities(owner)) {
      if (child === owner) continue;
      for (const col of collectEntityColumns(child)) {
        if (names.has(col.name)) {
          addEnumValues(columns, col, dialect);
          continue;
        }
        names.add(col.name);
        columns.push({ ...col, options: { ...col.options, nullable: true } });
      }
    }
  }
  return columns;
}

/**
 * The columns of the table `entities` are mapped to ({@link collectTableColumns}
 * when it is one entity). Where several declare a column, the first
 * declaration counts, with the enum values of all; only the type of a join
 * column that references another column than the key gives way to that of a
 * `@Column`. The primary key is
 * the first entity's, and a column one of them declares generated is left to
 * {@link mergeComputedColumns}.
 */
export function mergeTableColumns(
  entities: ReadonlyArray<ClazzType<any>>,
  dialect?: string,
  columnsOf: (entity: ClazzType<any>) => EntityColumnDef[] = (entity) =>
    collectTableColumns(entity, dialect),
): EntityColumnDef[] {
  const [first, ...others] = entities;
  if (others.length === 0) return columnsOf(first);
  const key = (name: string) => (dialect === "postgres" ? name : name.toLowerCase());
  const merged = [...columnsOf(first)];
  for (const { name, options, holdsOther } of others.flatMap(columnsOf)) {
    // Only PostgreSQL can generate a column besides the key.
    const autoIncrement =
      dialect === "postgres" && !options.primary ? options.autoIncrement : false;
    const own = { ...options, primary: false, autoIncrement };
    const i = merged.findIndex((held) => key(held.name) === key(name));
    if (i < 0) {
      merged.push({ name, options: own, holdsOther });
    } else if (merged[i].holdsOther && !holdsOther) {
      const { primary, nullable } = merged[i].options;
      merged[i] = { name: merged[i].name, options: { ...own, primary, nullable } };
    } else {
      addEnumValues(merged, { name: merged[i].name, options }, dialect);
    }
  }
  const generated = new Set(mergeComputedColumns(entities).map((cc) => key(cc.name)));
  return merged.filter((col) => !generated.has(key(col.name)));
}

/** The generated columns of a table that several entities are mapped to, each name once. */
export function mergeComputedColumns(
  entities: ReadonlyArray<ClazzType<any>>,
): ComputedColumnMetadata[] {
  const byName = new Map<string, ComputedColumnMetadata>();
  for (const computed of entities.flatMap((entity) => collectTableComputedColumns(entity))) {
    if (!byName.has(computed.name)) byName.set(computed.name, computed);
  }
  return [...byName.values()];
}

/**
 * Adds the enum values of `col` to the column of the same name in `columns`.
 * The rows of every class that declares the column are in one table, so it
 * has to take the values of all of them.
 *
 * MySQL refuses a list with two values that the collation of the column takes
 * for equal, such as `Calm` and `calm`, and stores either one as the value it
 * has. So there the first of them stands for both.
 */
function addEnumValues(columns: EntityColumnDef[], col: EntityColumnDef, dialect?: string): void {
  const i = columns.findIndex((c) => c.name === col.name);
  const { type, enumValues } = columns[i].options;
  if (type !== "enum" || col.options.type !== "enum" || !col.options.enumValues) return;
  const held = enumValues ?? [];
  const added =
    dialect === "mysql"
      ? col.options.enumValues.filter(
          (value) => held.includes(value) || !held.some((other) => equalInCollation(other, value)),
        )
      : col.options.enumValues;
  const merged = mergeEnumValues(held, added);
  columns[i] = { ...columns[i], options: { ...columns[i].options, enumValues: merged } };
}

/** Whether two values differ at most in case, accents or trailing spaces, which most MySQL collations ignore. */
function equalInCollation(a: string, b: string): boolean {
  return a.trimEnd().localeCompare(b.trimEnd(), "en", { sensitivity: "base" }) === 0;
}

/**
 * `columns` of the table `entity` owns, each enum column with the values that
 * every class of a SINGLE_TABLE hierarchy declares for it, and with the name
 * of the PostgreSQL type the column has.
 */
export function withTableEnumValues<T>(
  entity: ClazzType<T>,
  columns: ColumnMetadata[],
  dialect?: string,
): ColumnMetadata[] {
  if (inheritance.getStrategy(entity) !== "SINGLE_TABLE") return columns;
  const ofTable = new Map(collectDeclaredTableColumns(entity, dialect).map((col) => [col.name, col.options]));
  return columns.map((col) => {
    const shared = ofTable.get(col.name);
    if (col.options?.type !== "enum" || !shared) return col;
    return { ...col, options: { ...col.options, enumValues: shared.enumValues, enumName: shared.enumName } };
  });
}

/**
 * The `@ComputedColumn`s an entity declares, inherited ones included (the
 * decorator stores them on the prototype chain).
 */
export function declaredComputedColumns<T>(
  entity: ClazzType<T>,
): ComputedColumnMetadata[] {
  return cachedClassMetadata<ComputedColumnMetadata[]>(COMPUTED_COLUMN_TOKEN, entity.prototype) ?? [];
}

/**
 * The generated columns of the table `entity` owns — the
 * {@link collectTableColumns} layout for `@ComputedColumn`s:
 *
 * - SINGLE_TABLE root: its own, then every child's, each name once.
 * - SINGLE_TABLE child: its root's table.
 * - JOINED child: the ones it declares; an inherited one lives on the root's
 *   table, next to the columns its expression reads.
 * - JOINED root, TABLE_PER_CLASS and no hierarchy: the entity's, inherited
 *   ones included.
 */
export function collectTableComputedColumns<T>(
  entity: ClazzType<T>,
): ComputedColumnMetadata[] {
  const owner = tableOwnerEntity(entity);
  const strategy = inheritance.getStrategy(owner);
  const computed = declaredComputedColumns(owner);
  if (strategy !== "SINGLE_TABLE" && strategy !== "JOINED") return computed;

  if (inheritance.isChildEntity(owner)) {
    const root = inheritance.getRoot(owner);
    if (!root) return computed;
    const inherited = new Set(declaredComputedColumns(root).map((c) => c.name));
    return computed.filter((c) => !inherited.has(c.name));
  }

  if (strategy !== "SINGLE_TABLE") return computed;
  const names = new Set(computed.map((c) => c.name));
  const columns = [...computed];
  for (const child of inheritance.getConcreteEntities(owner)) {
    if (child === owner) continue;
    for (const cc of declaredComputedColumns(child)) {
      if (names.has(cc.name)) continue;
      names.add(cc.name);
      columns.push(cc);
    }
  }
  return columns;
}
