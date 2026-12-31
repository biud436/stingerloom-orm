import { joinColumnShape } from "../../core/generators/RelatedPkTypeResolver";
import type { ColumnType } from "../../decorators/Column";
import type { DialectTypes } from "../catalog/DialectCatalog";
import { isNumberLiteral } from "../catalog/sqlLiterals";
import type {
  EntityModel,
  EntityModelField,
  ModelColumnField,
  ModelIndex,
  ModelRelationField,
} from "../EntityModel";
import {
  ColumnIR,
  DefaultValue,
  ForeignKeyIR,
  TableIR,
  validateTableIR,
} from "../SchemaIR";
import { IntrospectionTypeMapper } from "../TypeMapper";
import {
  columnNameToPropertyName,
  fkToPropertyName,
  PropertyNamer,
  SchemaNaming,
} from "./Naming";
import { IndexNaming } from "./IndexNaming";
import { TypeChoice, TypeOracle } from "./TypeSelection";

/** What lowering one table needs to know beyond the table itself. */
export interface LoweringContext {
  types: DialectTypes;
  oracle: TypeOracle;
  naming: SchemaNaming;
  /** The index names of every table generated. Those of the table itself when absent. */
  indexNaming?: IndexNaming;
  /**
   * Tables being generated. A foreign key to any other table stays a plain
   * column, since a relation would import a class that is not generated.
   * When absent every referenced table is assumed to be generated.
   */
  generatedTables?: ReadonlySet<string>;
  /** Every table read, by name — used to inspect foreign key targets. */
  tables?: ReadonlyMap<string, TableIR>;
  /** Primary keys per table, when only rows (not whole tables) were supplied. */
  primaryKeysByTable?: Record<string, string[]>;
}

const TIMESTAMP_TYPES = new Set<ColumnType>(["datetime", "timestamp", "timestamptz", "date"]);
const NUMERIC_TYPES = new Set<ColumnType>(["int", "bigint", "float", "double", "decimal", "number"]);

/**
 * Lowers one table of the IR to the {@link EntityModel} both emitters print.
 *
 * Every decision that loses information — a type the ORM cannot recreate, a
 * foreign key that cannot be a relation, an index the ORM cannot declare, a
 * default a timestamp marker replaces — is recorded as a note on the field or
 * the entity. Nothing is dropped or changed without one.
 */
export function lowerTable(table: TableIR, ctx: LoweringContext): EntityModel {
  validateTableIR(table);

  const className = ctx.naming.classNameOf(table.name);
  const notes: string[] = [];
  const columnByName = new Map(table.columns.map((c) => [c.name, c]));
  const columns = keyInOrder(table, columnByName);
  const position = new Map(columns.map((c, i) => [c.name, i]));
  const primaryKey = new Set(table.primaryKey);

  if (table.primaryKey.length === 0) {
    notes.push(
      `Table "${table.name}" has no primary key. The ORM identifies rows by ` +
        "their primary key, so declare the column(s) that identify a row as primary.",
    );
  }

  if (table.virtual) {
    notes.push(
      `Table "${table.name}" is a virtual table (${table.virtual}). Synchronizing this entity ` +
        "would create an ordinary table instead. Create it in a migration.",
    );
  }
  if (table.versioned) {
    notes.push(
      `Table "${table.name}" is system-versioned. Synchronizing this entity would create ` +
        "an ordinary table, which keeps no history. Create it in a migration.",
    );
  }
  for (const { name, definition } of table.constraints ?? []) {
    notes.push(
      `${name ? `Constraint "${name}"` : "A constraint"} is not declared: ${definition}. ` +
        "There is no entity option for it. Recreate it in a migration.",
    );
  }

  // ── Which foreign keys become relations ─────────────────────────────────
  const relationFks: ForeignKeyIR[] = [];
  const relationColumns = new Set<string>();
  const byPosition = (fk: ForeignKeyIR) =>
    position.get(fk.columns[0]) ?? Number.MAX_SAFE_INTEGER;
  const foreignKeys = [...table.foreignKeys].sort(
    (a, b) => byPosition(a) - byPosition(b) || a.columns[0].localeCompare(b.columns[0]),
  );
  for (const fk of foreignKeys) {
    const blocked = relationBlocker(fk, table, ctx, relationColumns);
    if (blocked) {
      notes.push(blocked);
      continue;
    }
    relationFks.push(fk);
    for (const column of fk.columns) relationColumns.add(column);
  }
  // A foreign key column that is also part of the primary key (closure and
  // join tables) is declared as a primary column *and* as the relation, and
  // so is one that a relation cannot declare by itself.
  const declared = new Set(
    table.columns.filter((c) => primaryKey.has(c.name) || needsColumn(c, table, ctx)).map((c) => c.name),
  );
  const relationOnly = new Set([...relationColumns].filter((c) => !declared.has(c)));
  const isBeside = ({ columns: [column, ...rest] }: ForeignKeyIR) =>
    rest.length === 0 && declared.has(column) && !primaryKey.has(column);

  // ── Property names ──────────────────────────────────────────────────────
  const namer = new PropertyNamer();
  for (const column of relationOnly) namer.reserveJoinColumn(column);
  const propertyOf = new Map<string, string>();
  columns.forEach((col, i) => {
    if (relationOnly.has(col.name)) return;
    propertyOf.set(col.name, namer.claim(columnNameToPropertyName(col.name) || `column${i + 1}`));
  });
  const relationNames = new Map<ForeignKeyIR, string>();
  const nameRelation = (fk: ForeignKeyIR, fallback: string[] = []) => {
    const targetClass = ctx.naming.classNameOf(fk.referencedTable);
    const names =
      fk.columns.length > 1
        ? compositeRelationNames(fk, targetClass)
        : [fkToPropertyName(fk.columns[0]), columnNameToPropertyName(fk.columns[0]), ...fallback];
    relationNames.set(fk, namer.claimRelation(fk.columns, ...names));
  };
  // The class name is a fallback for a column that holds the usual name itself.
  // It may be the usual name of another relation, so these come last.
  for (const fk of relationFks) if (!isBeside(fk)) nameRelation(fk);
  for (const fk of relationFks) {
    if (isBeside(fk)) nameRelation(fk, [classToPropertyName(ctx.naming.classNameOf(fk.referencedTable))]);
  }

  // ── Indexes ─────────────────────────────────────────────────────────────
  const classIndexes: ModelIndex[] = [];
  const propertyIndexed = new Set<string>();
  const indexNaming = ctx.indexNaming ?? new IndexNaming([table], ctx.types.dialect);
  for (const idx of table.indexes) {
    // The primary key's own index. One over the same columns in another order
    // is a separate index, which join tables often have.
    const isKey = sameList(idx.columns, table.primaryKey);
    if (isKey && idx.unsupported.length === 0 && !idx.undeclared) continue;
    if (isKey || idx.unsupported.length > 0) {
      notes.push(
        `Index "${idx.name}" is not declared: ${[...idx.unsupported, ...(idx.undeclared ?? [])].join("; ")} ` +
          "cannot be expressed with the ORM's index options. Recreate it in a migration.",
      );
      continue;
    }
    if (idx.columns.length === 0) continue;
    if (
      ctx.types.foreignKeysCreateIndexes &&
      !idx.unique &&
      relationFks.some((fk) => sameList(fk.columns, idx.columns))
    ) {
      // The engine creates this index for the foreign key by itself.
      continue;
    }
    if (!relationOnly.has(idx.columns[0]) && indexNaming.fitsProperty(table.name, idx)) {
      propertyIndexed.add(idx.columns[0]);
      continue;
    }
    if (idx.undeclared) {
      notes.push(
        `Index "${idx.name}" is declared without ${idx.undeclared.join(" and ")}: ` +
          "there is no index option for it.",
      );
    }
    classIndexes.push({
      columns: idx.columns.map((c) => propertyOf.get(c) ?? c),
      // SQLite's implicit UNIQUE-constraint indexes carry reserved names
      // (sqlite_autoindex_<table>_<n>); re-creating one by that name fails
      // with "object name reserved for internal use".
      name: /^sqlite_autoindex_/i.test(idx.name) ? undefined : idx.name,
      unique: idx.unique,
    });
  }

  // ── Fields ──────────────────────────────────────────────────────────────
  const fields: EntityModelField[] = [];
  for (const col of columns) {
    if (relationOnly.has(col.name)) continue;
    fields.push(
      lowerColumn(col, table, ctx, {
        propertyName: propertyOf.get(col.name)!,
        primary: primaryKey.has(col.name),
        fkPrimary: primaryKey.has(col.name) && relationColumns.has(col.name),
        index: propertyIndexed.has(col.name),
      }),
    );
  }
  const referencedClasses = new Set<string>();
  relationFks.forEach((fk) => {
    const relation = lowerRelation(fk, relationNames.get(fk)!, table, columnByName, declared, ctx);
    if (!relation.selfReference) referencedClasses.add(relation.targetClass);
    fields.push(relation);
  });

  return {
    tableName: table.name,
    className,
    fields,
    classIndexes,
    referencedClasses: [...referencedClasses].sort(),
    notes,
  };
}

/**
 * The table's columns, with those of the primary key in the key's own order:
 * the ORM creates a key over several columns in the order they are declared.
 */
function keyInOrder(table: TableIR, columnByName: ReadonlyMap<string, ColumnIR>): ColumnIR[] {
  const key = [...table.primaryKey];
  return table.columns.map((col) =>
    table.primaryKey.includes(col.name) ? columnByName.get(key.shift()!)! : col,
  );
}

/**
 * Whether a foreign key column has to be declared as a column besides the
 * relation: a relation has no option for the values of an enum or the elements
 * of an array, and `referencedColumn` takes a declared column only.
 */
function needsColumn(col: ColumnIR, table: TableIR, ctx: LoweringContext): boolean {
  const { type } = ctx.oracle.choose(col.type, { tableName: table.name, columnName: col.name }).orm;
  if (type === "enum" || type === "array") return true;
  return [...(ctx.tables?.values() ?? [])].some((other) =>
    other.foreignKeys.some(
      (fk) => !fk.referencedSchema && fk.referencedTable === table.name && fk.referencedColumns.includes(col.name),
    ),
  );
}

/** Why a foreign key cannot be declared as a relation, or null when it can. */
function relationBlocker(
  fk: ForeignKeyIR,
  table: TableIR,
  ctx: LoweringContext,
  taken: ReadonlySet<string>,
): string | null {
  const target = `${fk.referencedSchema ? `${fk.referencedSchema}.` : ""}${fk.referencedTable}`;
  const spelled = [
    `(${fk.columns.join(", ")}) → ${target}(${fk.referencedColumns.join(", ")})`,
    ...(fk.undeclared ?? []),
  ].join(" ");
  if (fk.referencedSchema) {
    return (
      `Foreign key ${spelled} is not declared: it references a table in another ` +
      "schema. The column is kept as a plain column."
    );
  }
  if (ctx.generatedTables && !ctx.generatedTables.has(fk.referencedTable)) {
    return (
      `Foreign key ${spelled} is not declared as a relation: "${fk.referencedTable}" ` +
      "is not among the generated tables. The column is kept as a plain column."
    );
  }
  if (fk.columns.length > 1) {
    const targetPks =
      ctx.tables?.get(fk.referencedTable)?.primaryKey ??
      ctx.primaryKeysByTable?.[fk.referencedTable];
    if (targetPks && !sameSet(fk.referencedColumns, targetPks)) {
      return (
        `Composite foreign key ${spelled} is not declared: it references ` +
        `(${fk.referencedColumns.join(", ")}), not the primary key of "${fk.referencedTable}" ` +
        `(${targetPks.join(", ") || "none"}), and a relation over several columns references ` +
        "the whole primary key. Its columns are kept as plain columns."
      );
    }
  }
  const held = fk.columns.find((column) => taken.has(column));
  if (held) {
    return (
      `Foreign key ${spelled} is not declared: column "${held}" already ` +
      `holds another relation on "${table.name}".`
    );
  }
  return null;
}

function classToPropertyName(className: string): string {
  return className.charAt(0).toLowerCase() + className.slice(1);
}

/**
 * Property names for a relation over several columns, best first: the words
 * its columns share (`order` for `order_region` and `order_no`), then the
 * target's class name (`membership` for `Membership`).
 */
function compositeRelationNames(fk: ForeignKeyIR, targetClass: string): string[] {
  const split = fk.columns.map((column) => column.split("_"));
  const shared: string[] = [];
  for (let i = 0; split.every((words) => i < words.length - 1 && words[i] === split[0][i]); i++) {
    shared.push(split[0][i]);
  }
  return [
    columnNameToPropertyName(shared.join("_")),
    classToPropertyName(targetClass),
  ];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name) => b.includes(name));
}

function lowerColumn(
  col: ColumnIR,
  table: TableIR,
  ctx: LoweringContext,
  place: { propertyName: string; primary: boolean; fkPrimary: boolean; index: boolean },
): ModelColumnField {
  const choice = ctx.oracle.choose(col.type, { tableName: table.name, columnName: col.name });
  const orm = choice.orm;
  const warnings: string[] = [];

  // A primary key is never nullable, whatever the catalog says.
  const nullable = place.primary ? false : col.nullable;
  const generated =
    place.primary &&
    table.primaryKey.length === 1 &&
    col.identity &&
    (orm.type === "int" || orm.type === "bigint");
  if (col.identity && !generated) {
    warnings.push(
      "The database generates this column's value (identity / auto-increment), " +
        "which the entity declares only for a single integer primary key.",
    );
  }

  const typeNote = describeTypeLoss(col, choice);
  if (typeNote) warnings.push(typeNote);

  const timestamp = place.primary ? undefined : timestampRole(place.propertyName, orm.type, nullable);

  let defaultLiteral: string | undefined;
  if (col.default && !generated) {
    const raw = col.rawDefault ?? describeDefault(col.default);
    if (timestamp && col.default.kind !== "null") {
      warnings.push(
        `DEFAULT ${raw} is not declared: as ${TIMESTAMP_ROLE_NAMES[timestamp]} ` +
          "the column is filled in by the ORM instead.",
      );
    } else {
      const lowered = lowerDefault(col.default, choice, raw, ctx.types.dialect === "sqlite");
      if (lowered.note) warnings.push(lowered.note);
      defaultLiteral = lowered.literal;
    }
  }
  if (col.onUpdate) {
    warnings.push(
      timestamp === "update"
        ? `ON UPDATE ${col.onUpdate} is not declared: as an update timestamp the column is set by the ORM on every save instead.`
        : `ON UPDATE ${col.onUpdate} is not declared — there is no column option for it.`,
    );
  }
  if (col.collation) {
    warnings.push(`COLLATE ${col.collation} is not declared — there is no column option for it.`);
  }
  if (col.generatedExpression !== undefined) {
    warnings.push(
      "This is a generated column" +
        (col.generatedExpression ? ` (GENERATED ALWAYS AS (${col.generatedExpression}))` : "") +
        ", emitted as a plain column. Declare it as a computed column to keep the database computing it.",
    );
  }

  const baseTsType = timestamp ? "Date" : IntrospectionTypeMapper.toTsType(orm.type);
  const field: ModelColumnField = {
    kind: "column",
    propertyName: place.propertyName,
    columnName: col.name,
    needsNameOption: col.name !== place.propertyName,
    columnType: orm.type,
    // A nullable column really can hold null — say so, rather than handing
    // the caller a property type the database can violate.
    tsType: nullable && baseTsType !== "any" ? `${baseTsType} | null` : baseTsType,
    nullable,
    primary: place.primary,
    generated,
    fkPrimary: place.fkPrimary,
    index: place.index,
    timestamp,
  };
  if (orm.length !== undefined) field.length = orm.length;
  if (orm.precision !== undefined) field.precision = orm.precision;
  if (orm.scale !== undefined) field.scale = orm.scale;
  if (orm.enumValues !== undefined) field.enumValues = orm.enumValues;
  if (orm.enumName !== undefined) field.enumName = orm.enumName;
  if (orm.arrayElementType !== undefined) field.arrayElementType = orm.arrayElementType;
  if (defaultLiteral !== undefined) field.defaultLiteral = defaultLiteral;
  if (warnings.length > 0) field.warnings = warnings;
  return field;
}

function lowerRelation(
  fk: ForeignKeyIR,
  propertyName: string,
  table: TableIR,
  columnByName: ReadonlyMap<string, ColumnIR>,
  declared: ReadonlySet<string>,
  ctx: LoweringContext,
): ModelRelationField {
  if (fk.columns.length > 1) {
    return lowerCompositeRelation(fk, propertyName, table, columnByName, declared, ctx);
  }
  const columnName = fk.columns[0];
  const col = columnByName.get(columnName)!;
  const at = { tableName: table.name, columnName };
  const choice = ctx.oracle.choose(col.type, at);
  const warnings: string[] = [];

  const referencedColumn = fk.referencedColumns[0];
  const target = ctx.tables?.get(fk.referencedTable);
  if (target && !isUnique(target, referencedColumn)) {
    // MariaDB, and MySQL before 8.4, take any indexed column.
    warnings.push(
      `"${fk.referencedTable}"."${referencedColumn}" is not unique, so the relation ` +
        "loads only one of the rows that share a value.",
    );
  }

  // Unless a column declares it, the join column is created from the relation
  // column's type and the size of the referenced column — there is no option
  // for the size. Only checkable when the referenced table was read too.
  if (target && !declared.has(columnName)) {
    const held = { options: targetColumnType(target, referencedColumn, ctx) };
    const isKey = target.primaryKey.includes(referencedColumn);
    const created = ctx.oracle.render(joinColumnShape(isKey ? held : undefined, held, choice.orm.type), at);
    if (ctx.types.compareTypes(col.type, created.created) === "different") {
      warnings.push(
        `The database declares "${col.nativeType}" for "${columnName}", but the ` +
          `relation's join column is created as "${created.ddl}" — its type comes ` +
          "from the relation column and its length from the referenced column.",
      );
    }
  }
  if (!declared.has(columnName) && col.default && col.default.kind !== "null") {
    warnings.push(
      `DEFAULT ${col.rawDefault ?? describeDefault(col.default)} on "${columnName}" ` +
        "is not declared — a relation's join column has no default option.",
    );
  }
  if (!declared.has(columnName)) warnings.push(...joinColumnCollation(col));
  warnings.push(...undeclaredClauses(fk));

  const relation: ModelRelationField = {
    kind: "manyToOne",
    propertyName,
    targetClass: ctx.naming.classNameOf(fk.referencedTable),
    selfReference: fk.referencedTable === table.name,
    fkColumn: columnName,
    fkType: choice.orm.type,
    fkNullable: col.nullable,
    referencedColumn,
  };
  if (fk.onDelete !== "NO ACTION") relation.onDelete = fk.onDelete;
  if (fk.onUpdate !== "NO ACTION") relation.onUpdate = fk.onUpdate;
  if (warnings.length > 0) relation.warnings = warnings;
  return relation;
}

/**
 * A foreign key over several columns, as a relation with one join column per
 * column. Each column keeps its own type and nullability and names the target
 * column it holds; its length comes from that target column.
 */
function lowerCompositeRelation(
  fk: ForeignKeyIR,
  propertyName: string,
  table: TableIR,
  columnByName: ReadonlyMap<string, ColumnIR>,
  declared: ReadonlySet<string>,
  ctx: LoweringContext,
): ModelRelationField {
  const warnings: string[] = [];
  const target = ctx.tables?.get(fk.referencedTable);
  const fkColumns: NonNullable<ModelRelationField["fkColumns"]> = fk.columns.map((columnName, i) => {
    const col = columnByName.get(columnName)!;
    const at = { tableName: table.name, columnName };
    const choice = ctx.oracle.choose(col.type, at);
    const referencedColumn = fk.referencedColumns[i];
    if (target && !declared.has(columnName)) {
      const targetLength = targetColumnType(target, referencedColumn, ctx)?.length;
      const created = ctx.oracle.render(
        { type: choice.orm.type, ...(targetLength !== undefined ? { length: targetLength } : {}) },
        at,
      );
      if (ctx.types.compareTypes(col.type, created.created) === "different") {
        warnings.push(
          `The database declares "${col.nativeType}" for "${columnName}", but the ` +
            `relation's join column is created as "${created.ddl}" — its type comes ` +
            `from the relation column and its length from "${fk.referencedTable}"."${referencedColumn}".`,
        );
      }
    }
    if (!declared.has(columnName) && col.default && col.default.kind !== "null") {
      warnings.push(
        `DEFAULT ${col.rawDefault ?? describeDefault(col.default)} on "${columnName}" ` +
          "is not declared — a relation's join column has no default option.",
      );
    }
    if (!declared.has(columnName)) warnings.push(...joinColumnCollation(col));
    return { column: columnName, type: choice.orm.type, nullable: col.nullable, referencedColumn };
  });
  warnings.push(...undeclaredClauses(fk));

  const relation: ModelRelationField = {
    kind: "manyToOne",
    propertyName,
    targetClass: ctx.naming.classNameOf(fk.referencedTable),
    selfReference: fk.referencedTable === table.name,
    fkColumn: fkColumns[0].column,
    fkType: fkColumns[0].type,
    fkNullable: fkColumns[0].nullable,
    fkColumns,
  };
  if (fk.onDelete !== "NO ACTION") relation.onDelete = fk.onDelete;
  if (fk.onUpdate !== "NO ACTION") relation.onUpdate = fk.onUpdate;
  if (warnings.length > 0) relation.warnings = warnings;
  return relation;
}

function joinColumnCollation(col: ColumnIR): string[] {
  if (!col.collation) return [];
  return [
    `COLLATE ${col.collation} on "${col.name}" is not declared — a relation's join column has no option for it.`,
  ];
}

function undeclaredClauses(fk: ForeignKeyIR): string[] {
  return (fk.undeclared ?? []).map((clause) =>
    clause.startsWith("ON DELETE")
      ? `${clause} is declared as ${fk.onDelete} on every column of the key — a relation has no option for some of them.`
      : `${clause} is not declared — a relation has no option for it.`,
  );
}

/**
 * Whether a column holds each value once: the whole primary key, or a unique
 * index on it alone. One with `INCLUDE` lists more columns than its key.
 */
function isUnique(table: TableIR, column: string): boolean {
  return (
    sameList(table.primaryKey, [column]) ||
    table.indexes.some(
      (idx) =>
        idx.unique &&
        (sameList(idx.columns, [column]) || (idx.columns[0] === column && idx.unsupported.some((part) => part.startsWith("INCLUDE")))),
    )
  );
}

/** The type of a target column as the generated target entity declares it. */
function targetColumnType(target: TableIR, column: string, ctx: LoweringContext): TypeChoice["orm"] | undefined {
  const col = target.columns.find((c) => c.name === column);
  return col && ctx.oracle.choose(col.type, { tableName: target.name, columnName: col.name }).orm;
}

function describeTypeLoss(col: ColumnIR, choice: TypeChoice): string | null {
  if (choice.fidelity !== "different") return null;
  if (col.type.kind === "other" || col.type.kind === "time") {
    return (
      `No ORM column type matches "${col.nativeType}" — mapped to "${choice.orm.type}", ` +
      `which is created as "${choice.createdDdl}". Synchronizing this entity will NOT ` +
      "recreate the original type; register a custom column type or edit this column by hand."
    );
  }
  return (
    `The database declares "${col.nativeType}", but this entity creates ` +
    `"${choice.createdDdl}" — synchronizing it would change the column.`
  );
}

const TIMESTAMP_ROLE_NAMES = {
  create: "a create timestamp",
  update: "an update timestamp",
  deletedAt: "a soft-delete marker",
} as const;

/**
 * `@CreateTimestamp` / `@UpdateTimestamp` / `@DeletedAt` (`.createTimestamp()`
 * / `.updateTimestamp()` / `.deletedAt()`) for the conventional names.
 */
function timestampRole(
  propertyName: string,
  type: ColumnType,
  nullable: boolean,
): ModelColumnField["timestamp"] {
  if (!TIMESTAMP_TYPES.has(type)) return undefined;
  if (propertyName === "createdAt" && !nullable) return "create";
  if (propertyName === "updatedAt" && !nullable) return "update";
  if (propertyName === "deletedAt" && nullable) return "deletedAt";
  return undefined;
}

/**
 * The TypeScript literal for a column default under the ORM's `default`
 * option, where a string wrapped in parentheses is raw SQL and anything else
 * is a value.
 */
function lowerDefault(
  value: DefaultValue,
  { orm: { type }, created, createdDdl }: TypeChoice,
  raw: string,
  sqlite: boolean,
): { literal?: string; note?: string } {
  const number = (text: string) => {
    // SQLite has one integer type, whatever a column declares.
    if (!sqlite && !fitsInteger(text, created)) {
      return { note: `DEFAULT ${raw} is not declared: it is out of the range of "${createdDdl}".` };
    }
    // SQLite keeps an unquoted number: 1.10 in a text column is '1.1'.
    if (sqlite && !NUMERIC_TYPES.has(type) && (type === "blob" || !/^(0|-?[1-9]\d{0,14})$/.test(text))) {
      return { literal: JSON.stringify(`(${text})`) };
    }
    return numberLiteral(text, type);
  };
  switch (value.kind) {
    case "null":
      // DEFAULT NULL is what a column without a default does anyway.
      return {};
    case "sequence":
      return {
        note: `DEFAULT ${raw} is not declared: the ORM generates values only for a single integer primary key.`,
      };
    case "expression":
      return { literal: JSON.stringify(`(${value.sql})`) };
    case "boolean":
      if (type === "boolean") return { literal: String(value.value) };
      if (NUMERIC_TYPES.has(type)) return { literal: value.value ? "1" : "0" };
      // TRUE is another name of 1 on SQLite.
      if (sqlite) return number(value.value ? "1" : "0");
      return { literal: JSON.stringify(String(value.value)) };
    case "number":
      return number(value.value);
    case "string":
      if (NUMERIC_TYPES.has(type) && isNumberLiteral(value.value)) {
        return number(value.value.trim());
      }
      if (type === "boolean") {
        const flag = booleanWord(value.value);
        if (flag !== null) return { literal: String(flag) };
      }
      if (/^\(.*\)$/s.test(value.value)) {
        return {
          note:
            `DEFAULT ${raw} is not declared: the ORM reads a default string wrapped ` +
            "in parentheses as SQL, so this literal cannot be written as one.",
        };
      }
      return { literal: JSON.stringify(value.value) };
  }
}

/** Whether an integer literal is in the range of `type`. True for any other type. */
function fitsInteger(text: string, type: TypeChoice["created"]): boolean {
  if (type.kind !== "integer" || !/^[+-]?\d+$/.test(text)) return true;
  const value = BigInt(text.replace(/^\+/, ""));
  const limit = BigInt(2) ** BigInt(type.bytes * 8 - (type.unsigned ? 0 : 1));
  return value < limit && value >= (type.unsigned ? BigInt(0) : -limit);
}

function numberLiteral(text: string, type: ColumnType): { literal?: string; note?: string } {
  if (type === "boolean" && (text === "0" || text === "1")) {
    return { literal: text === "1" ? "true" : "false" };
  }
  if (!NUMERIC_TYPES.has(type)) return { literal: JSON.stringify(text) };
  const n = Number(text);
  // A JS number holds about 15 digits, and an integer only up to 2^53; the ORM
  // passes a string default through as a quoted literal, which every dialect
  // casts back. A float column holds the same double the number does.
  const exact = type === "float" || type === "double" || sameDecimal(text, String(n));
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)) || !exact) {
    return { literal: JSON.stringify(text.replace(/^\+/, "")) };
  }
  return { literal: String(n) };
}

/** Whether two number literals state the same value, digit for digit. */
function sameDecimal(a: string, b: string): boolean {
  return decimalKey(a) === decimalKey(b);
}

/** A number literal without the zeros and the exponent it may be written with. */
function decimalKey(literal: string): string {
  const match = /^([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(literal.trim());
  if (!match) return literal;
  const [, sign, whole, fraction, exponent] = match;
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  if (significant === "") return "0";
  const scale = Number(exponent ?? 0) - fraction.length + (digits.length - significant.length);
  return `${sign === "-" ? "-" : ""}${significant}e${scale}`;
}

function booleanWord(text: string): boolean | null {
  switch (text.trim().toLowerCase()) {
    case "t":
    case "true":
    case "1":
    case "y":
    case "yes":
    case "on":
      return true;
    case "f":
    case "false":
    case "0":
    case "n":
    case "no":
    case "off":
      return false;
    default:
      return null;
  }
}

function describeDefault(value: DefaultValue): string {
  switch (value.kind) {
    case "string":
      return `'${value.value.replace(/'/g, "''")}'`;
    case "number":
      return value.value;
    case "boolean":
      return value.value ? "TRUE" : "FALSE";
    case "null":
      return "NULL";
    case "expression":
      return value.sql;
    case "sequence":
      return "(sequence)";
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
