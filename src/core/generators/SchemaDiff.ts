/* eslint-disable @typescript-eslint/no-explicit-any */
import sql from "../../utils/sqlTag";
import { ClazzType } from "../../utils";
import { ColumnOption } from "../../decorators/Column";
import {
  ENTITY_TOKEN,
  EntityMetadata,
  getEntitySchema,
} from "../../decorators/Entity";
import { ComputedColumnMetadata } from "../../decorators/ComputedColumn";
import type { ReferentialAction } from "../../types/ReferentialAction";
import {
  MANY_TO_MANY_TOKEN,
  ManyToManyMetadata,
} from "../../decorators/ManyToMany";
import { SchemaDialect, SchemaGenerator, TableObjectDef } from "./SchemaGenerator";
import { type BlockingIndex, indexesBlockingDrops } from "./columnDropIndexes";
import {
  type JoinedForeignKey,
  type LinkedColumnChanges,
  linkColumnChanges,
} from "./linkedColumnChanges";
import { DefaultNamingStrategy, NamingStrategy } from "./NamingStrategy";
import { tableIndexEntities } from "./tableIndexes";
import { catalogName, fitGeneratedIndexName } from "./catalogName";
import {
  collectEntityColumns,
  collectTableColumns,
  type EntityColumnDef,
  mergeComputedColumns,
  mergeTableColumns,
  tableOwnerEntity,
} from "./entityColumns";
import {
  columnNameSimilarity,
  columnNamesLookRenamed,
} from "./columnRenameMatch";
import {
  ColumnDefinitionBuilder,
  createColumnDefinitionBuilder,
} from "../../dialects/ColumnDefinitionBuilder";
import {
  CatalogDefault,
  defaultMatches,
  readMySqlDefault,
  readPostgresDefault,
  readSqliteDefault,
} from "./columnDefaults";
import { InheritanceResolver } from "../InheritanceResolver";
import { enumValueChange, mergeEnumValues } from "./enumValueChange";
import { convertsValues, generatedKeyDefault } from "./postgresTypeChange";
import {
  readMariaDbColumnChecks,
  readMariaDbJsonColumns,
} from "../../introspection/catalog/mysql";
import { MySqlColumnExtras, readMySqlColumnExtras } from "./mySqlModifyColumn";

export interface ColumnChange {
  tableName: string;
  /**
   * PostgreSQL schema the table is pinned to via `@Entity({ schema })`, so
   * the generated DDL can name it. Undefined for an unpinned table and on
   * other dialects (backward compatible with hand-built diffs).
   */
  schema?: string;
  columnName: string;
  columnType?: string;
  /**
   * `columnType` reduced to the token INFORMATION_SCHEMA reports for it
   * (`CHAR(36)` → `CHAR`, `ENUM('a','b')` → `ENUM`, and on PostgreSQL
   * `"public"."x_enum"` → `USER-DEFINED`, `TEXT[]` → `ARRAY`). Set by
   * {@link SchemaDiff}; rename matching compares it against the DB's
   * `data_type`. Undefined on hand-built diffs, which fall back to
   * `columnType` with its arguments stripped.
   */
  comparisonType?: string;
  /**
   * `@Column({ renamedFrom })` on the added column — the old DB column name
   * the entity says this one replaces. Only set on addColumns.
   */
  renamedFrom?: string;
  /**
   * `@Column({ default })` on the column, set only when the column declares
   * one. On addColumns, ADD COLUMN gives an existing table the default a new
   * table gets. On alterColumns, MySQL's MODIFY COLUMN restates it: that
   * statement replaces the whole column definition, so a default left out of
   * it is removed from the column.
   */
  defaultValue?: string | number | boolean | null;
  /**
   * The column's current default as SQL that restores it (the text after
   * `SET DEFAULT`), or `null` when it has none. MySQL's MODIFY COLUMN keeps it
   * when the column declares no default, and a `down` migration restores it.
   * Set on alterColumns under {@link SchemaDiffOptions.detectDefaults}. On
   * MySQL / MariaDB it is set without that option too, unless the column
   * changes to a type of another kind, which may not accept the default. On
   * PostgreSQL it is set as well when the column's values have to be converted
   * with `USING`, which needs the default dropped and set again.
   */
  currentDefault?: string | null;
  /**
   * MySQL / MariaDB: the current default when `currentDefault` leaves it out
   * because the new type may not accept it. Putting the column back needs it.
   */
  previousDefault?: string | null;
  currentType?: string;
  /**
   * The column's whole current type as the server reports it, where
   * `currentType` holds only the type name: MySQL's `COLUMN_TYPE`
   * (`varchar(20)`, `enum('a','b')`) or PostgreSQL's `format_type()`
   * (`character varying(20)`, `text[]`, an enum type by name). A `down`
   * migration restores the column to it. Set on alterColumns; undefined on
   * SQLite and on hand-built diffs.
   */
  currentColumnType?: string;
  /**
   * MySQL / MariaDB: the parts of the column's definition that no entity
   * declares, which MODIFY COLUMN has to repeat. Set on alterColumns.
   */
  currentExtras?: MySqlColumnExtras;
  /**
   * MySQL / MariaDB and SQLite: the indexes to drop with the column, which
   * would keep it from going. An index of several dropped columns is listed
   * with the first. Set on dropColumns.
   */
  blockingIndexes?: BlockingIndex[];
  /** Whether the entity declares the column auto-increment. */
  autoIncrement?: boolean;
  /**
   * PostgreSQL: the sequence a serial column takes its values from, as the
   * column's default names it (`"User_id_seq"`). Its own type bounds the
   * values, so a change of the column's type has to reach it too. Set on
   * alterColumns.
   */
  currentSequence?: string;
  /**
   * MySQL / MariaDB: the values the column's ENUM type holds in the
   * database, in order. Set on alterColumns of ENUM columns, so an ALTER that
   * drops a value can be told apart from one that only adds values.
   */
  currentEnumValues?: string[];
  nullable?: boolean;
  /**
   * The DB column's current nullability (`is_nullable = "YES"`). Set on
   * alterColumns so the ALTER generators can (a) emit a PostgreSQL
   * `SET/DROP NOT NULL` action and (b) reverse it in a `down` migration.
   * Undefined on add/drop paths and on hand-built diffs (backward compatible).
   */
  currentNullable?: boolean;
  /**
   * `false` when the alter carries ONLY a nullability change (type and length
   * are unchanged) — generators then skip the `TYPE` rewrite, which on
   * PostgreSQL would force an unnecessary, possibly expensive, table rewrite.
   * Treated as a type/length alter when omitted (backward compatible).
   */
  typeChanged?: boolean;
  expectedLength?: number | null;
  actualLength?: number | null;
  expectedPrecision?: number | null;
  actualPrecision?: number | null;
  expectedScale?: number | null;
  actualScale?: number | null;
  enumValues?: string[];
}

export interface RenamedColumn {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  oldColumnName: string;
  newColumnName: string;
  columnType: string;
  /**
   * Why the pair was read as a rename: `"hint"` when the entity declared
   * `@Column({ renamedFrom })`, `"similar-name"` when the two names read as
   * the same column (`user_name` → `userName`). Undefined on hand-built diffs.
   */
  reason?: "hint" | "similar-name";
}

/**
 * An added column that *may* be a renamed one, reported instead of guessed.
 *
 * The diff refuses to turn a drop + add into a RENAME when several dropped
 * columns fit the added one, or when the names have nothing in common — a
 * wrong guess would carry the old column's rows into the new column. The
 * pair is applied as the declared drop + add; declare
 * `@Column({ renamedFrom })` to get the rename instead.
 */
export interface RenameCandidate {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  /** The added column that might be the old one under a new name. */
  newColumnName: string;
  /** Dropped columns of a compatible type, most similar name first. */
  candidateColumns: string[];
  columnType: string;
  /**
   * `"ambiguous"` — more than one dropped column fits.
   * `"dissimilar-names"` — exactly one fits by type, but the names do not
   * read as the same column.
   */
  reason: "ambiguous" | "dissimilar-names";
}

export interface EnumChange {
  /**
   * The type a column of an existing table uses, which can differ from the
   * declared `enumName`: PostgreSQL keeps a column's type when the column is
   * renamed.
   */
  enumName: string;
  addValues: string[];
  /**
   * The existing value that a value of `addValues` goes before, so that the
   * type keeps the declared order. A value without an entry goes to the end.
   */
  addBefore?: Record<string, string>;
  removeValues: string[];
  isNew: boolean;
}

/** A `@ComputedColumn` that exists on the entity but not in the DB table. */
export interface ComputedColumnChange {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  column: ComputedColumnMetadata;
}

/**
 * An index an entity declares on an existing table that the database does
 * not have under that name.
 */
/**
 * A column whose declared `@Column({ default })` differs from the default
 * the database has — reported only under
 * {@link SchemaDiffOptions.detectDefaults}.
 */
export interface ColumnDefaultChange {
  tableName: string;
  /** PostgreSQL: the schema the table was found in (see {@link ColumnChange.schema}). */
  schema?: string;
  columnName: string;
  /** The declared default. `null` drops the column's default. */
  defaultValue: string | number | boolean | null;
  /**
   * The current default as SQL that restores it, or undefined when the
   * column has none.
   */
  currentDefault?: string;
  /**
   * MySQL: whether the column takes NULL. MySQL leaves a nullable column whose
   * default was dropped with no default at all, so an INSERT that leaves it
   * out fails; there "no default" is written `SET DEFAULT NULL`.
   */
  nullable?: boolean;
}

export interface IndexChange {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  indexName: string;
  /**
   * The entity that declares the index. For a SINGLE_TABLE child it is the
   * child, while the table is its root's.
   */
  entity: ClazzType<any>;
}

/**
 * An index on an existing table that a migration drops, reported under
 * {@link SchemaDiffOptions.detectIndexes}.
 */
export interface IndexDropChange {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  /** The name as the database stores it. */
  indexName: string;
  /**
   * `"removed"`: the naming strategy named it after its own columns and no
   * entity declares it any more. `"redefined"`: an entity declares an index
   * by this name on other columns, or with other uniqueness, and
   * `addIndexes` holds that one.
   */
  reason: "removed" | "redefined";
  /** Its key columns, in order, as the database has them. */
  columns: string[];
  /** The statement that creates the index as the database has it. */
  definition: string;
  /** The entity whose table holds the index. */
  entity: ClazzType<any>;
}

/** An index as the catalog describes it. */
interface DbIndex {
  name: string;
  unique: boolean;
  /**
   * The index belongs to a constraint or one depends on it: a primary key, a
   * UNIQUE constraint, the index of a MySQL foreign key, an index a
   * PostgreSQL foreign key references. Never dropped.
   */
  constraint: boolean;
  /** Key columns in order; null when a key part is an expression. */
  columns: string[] | null;
  /** A MySQL FULLTEXT or SPATIAL index rather than a B-tree one. */
  special: boolean;
  /** The statement that creates it, or null when it cannot be rebuilt. */
  definition: string | null;
}

/**
 * A foreign key constraint an entity's relations call for on an existing
 * table that the database does not have under that name.
 */
export interface ForeignKeyChange {
  tableName: string;
  /** See {@link ColumnChange.schema}. */
  schema?: string;
  constraintName: string;
  /** The entity whose table holds the constraint. */
  entity: ClazzType<any>;
}

/** A `@ManyToMany` join table that does not exist in the database. */
/** A foreign key constraint's ON DELETE and ON UPDATE actions. */
export interface ForeignKeyActions {
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

/**
 * A foreign key constraint whose declared `onDelete` / `onUpdate` differs
 * from the database's — reported only under
 * {@link SchemaDiffOptions.detectForeignKeys}. A migration drops it and
 * adds it again.
 */
export interface ForeignKeyActionChange {
  tableName: string;
  /** PostgreSQL: the schema the table was found in (see {@link ColumnChange.schema}). */
  schema?: string;
  constraintName: string;
  /** The actions the database has. */
  current: ForeignKeyActions;
  /**
   * The constraint as the database has it, `FOREIGN KEY (…) REFERENCES …`,
   * for a `down` migration to add it back.
   */
  definition: string;
  entity: ClazzType<any>;
}

/**
 * A foreign key constraint a declared one takes the place of, because its
 * relation now references another table or column or its join column was
 * renamed. A migration drops it.
 */
export interface ForeignKeyDropChange {
  tableName: string;
  /** PostgreSQL: the schema the table was found in (see {@link ColumnChange.schema}). */
  schema?: string;
  constraintName: string;
  /** The columns it is on, as the database names them. */
  columns: string[];
  referencedTable: string;
  /** The name of the declared constraint. */
  replacedBy: string;
  /** See {@link ForeignKeyActionChange.definition}. */
  definition: string;
  entity: ClazzType<any>;
}

/**
 * A primary key that differs between an existing table and its entity.
 * Nothing changes it: the foreign keys that reference it would have to go
 * first, and the rows may not fit the new one.
 */
export interface PrimaryKeyDifference {
  tableName: string;
  entity: ClazzType<any>;
  /** The key's columns in the database, in table order. */
  current: string[];
  /** The key's columns as the entity declares them. */
  declared: string[];
  /**
   * How the columns differ, their order aside. `compatible`: the database's
   * key has every declared column and others too, as a partitioned table's
   * has to, or it is on other columns and the declared ones have a unique
   * index. In both, rows with different declared keys can be saved.
   */
  columns: "same" | "compatible" | "other";
  /** A key column the entity declares generated and the database does not generate. */
  notGenerated?: string;
}

/** A schema object by name, with the statement that creates it. */
export interface SchemaObjectDefinition {
  name: string;
  definition: string;
}

/** A column as SQLite's `PRAGMA table_xinfo` reports it. */
export interface SqliteColumn {
  name: string;
  /** The declared type, as written: `VARCHAR(20)`. */
  type: string;
  notNull: boolean;
  /** The default's SQL, or null when the column has none. */
  defaultValue: string | null;
  /** The column's position in the primary key, or 0. */
  primaryKey: number;
  /** 0 for a plain column, 1 for one a virtual table adds by itself, 2 or 3 for a generated one. */
  hidden: number;
}

/**
 * A SQLite table a migration recreates (see
 * {@link SchemaDiffResult.rebuildTables}), with what the database has, so
 * the migration can recreate it the other way in `down()`.
 */
export interface TableRebuild {
  tableName: string;
  entity: ClazzType<any>;
  /** The table's CREATE TABLE statement. */
  definition: string;
  /** The table's columns, in order. */
  columns: SqliteColumn[];
  /**
   * The indexes on the table that a CREATE INDEX statement made, with their
   * key columns (null when a key part is an expression).
   */
  indexes: Array<SchemaObjectDefinition & { columns: string[] | null }>;
  /** The triggers on the table, which dropping it drops too. */
  triggers: SchemaObjectDefinition[];
  /** The table's foreign keys. */
  foreignKeys: SqliteForeignKey[];
  /** The key columns of each UNIQUE constraint in the table definition. */
  uniqueConstraints: string[][];
}

/** A foreign key as SQLite's `PRAGMA foreign_key_list` reports it. */
export interface SqliteForeignKey {
  columns: string[];
  referencedTable: string;
  /** Null where the key references the parent's primary key implicitly. */
  referencedColumns: Array<string | null>;
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

export interface JoinTableChange {
  tableName: string;
  /** The entity declaring the owning side (`joinTable`) of the relation. */
  ownerEntity: ClazzType<any>;
}

export interface SchemaDiffResult {
  addTables: string[];
  dropTables: string[];
  addColumns: ColumnChange[];
  dropColumns: ColumnChange[];
  alterColumns: ColumnChange[];
  /**
   * MySQL / MariaDB: the changes in `alterColumns` that foreign keys join, to
   * be made together while those constraints are off.
   */
  linkedColumns?: LinkedColumnChanges[];
  renamedColumns?: RenamedColumn[];
  /**
   * Add/drop pairs that look like they *could* be renames but were not
   * applied as such. Reported by synchronize and by `migrate:generate` (as a
   * commented-out alternative), never executed.
   */
  renameCandidates?: RenameCandidate[];
  addTableEntityMap?: Record<string, ClazzType<any>>;
  enumChanges?: EnumChange[];
  /**
   * Generated columns to ADD. Kept apart from `addColumns` because their DDL
   * is a full `GENERATED ALWAYS AS (...)` definition, not a plain type — and
   * an existing generated column is never compared or dropped (expression
   * drift is left to hand-written migrations).
   */
  addComputedColumns?: ComputedColumnChange[];
  /**
   * `@ManyToMany` join tables to create — reported only under
   * {@link SchemaDiffOptions.detectJoinTables}.
   */
  addJoinTables?: JoinTableChange[];
  /**
   * Indexes to create on tables that already exist — reported only under
   * {@link SchemaDiffOptions.detectIndexes}.
   */
  addIndexes?: IndexChange[];
  /**
   * Indexes to drop from tables that already exist — reported only under
   * {@link SchemaDiffOptions.detectIndexes}.
   */
  dropIndexes?: IndexDropChange[];
  /**
   * Foreign key constraints to add to tables that already exist — reported
   * only under {@link SchemaDiffOptions.detectForeignKeys}.
   */
  addForeignKeys?: ForeignKeyChange[];
  /**
   * Foreign key constraints on tables that already exist whose `onDelete` /
   * `onUpdate` changed — reported only under
   * {@link SchemaDiffOptions.detectForeignKeys}.
   */
  alterForeignKeys?: ForeignKeyActionChange[];
  /**
   * Foreign key constraints to drop from tables that already exist, because
   * a declared one takes their place — reported only under
   * {@link SchemaDiffOptions.detectForeignKeys}.
   *
   * @internal
   */
  dropForeignKeys?: ForeignKeyDropChange[];
  /**
   * The existing tables whose primary key is not the declared one. For a
   * notice only: no migration changes it.
   *
   * @internal
   */
  primaryKeyDifferences?: PrimaryKeyDifference[];
  /**
   * The entities of each table that more than one is mapped to, in the order
   * they were passed. A change of the table names the first of them, or the
   * one that declares the index or the key.
   *
   * @internal
   */
  sharedTables?: ClazzType<any>[][];
  /**
   * Column defaults to set on tables that already exist — reported only
   * under {@link SchemaDiffOptions.detectDefaults}.
   */
  alterDefaults?: ColumnDefaultChange[];
  /**
   * SQLite: the existing tables a migration recreates, because they have a
   * change SQLite cannot make with ALTER TABLE — reported only under
   * {@link SchemaDiffOptions.detectTableRebuilds}. A rebuilt table takes
   * every change the diff lists for it.
   */
  rebuildTables?: TableRebuild[];
  /**
   * SQLite: the views of the database, in the order they were created, when
   * `rebuildTables` has any. SQLite cannot rename a table while a view
   * refers to its name, so a migration drops them before it recreates the
   * tables and creates them again after.
   */
  rebuildViews?: SchemaObjectDefinition[];
}

/**
 * Creates a SchemaDiffResult with defaults for optional fields.
 */
export function createSchemaDiffResult(
  partial?: Partial<SchemaDiffResult>,
): SchemaDiffResult {
  return {
    addTables: [],
    dropTables: [],
    addColumns: [],
    dropColumns: [],
    alterColumns: [],
    renamedColumns: [],
    renameCandidates: [],
    enumChanges: [],
    addComputedColumns: [],
    ...partial,
  };
}

interface DbColumnInfo {
  column_name: string;
  data_type: string;
  is_nullable: string;
  character_maximum_length?: number | null;
  numeric_precision?: number | null;
  numeric_scale?: number | null;
  /** The full type: MySQL's `COLUMN_TYPE`, PostgreSQL's `format_type()`. */
  column_type?: string | null;
  /** The catalog's default text (PostgreSQL, MySQL / MariaDB). */
  column_default?: string | null;
  /** PostgreSQL only: the type's own name, which `data_type` hides for an enum. */
  udt_name?: string | null;
  /** PostgreSQL only: the schema of that type. */
  udt_schema?: string | null;
  /** MySQL / MariaDB only: `EXTRA`, which marks an expression default. */
  extra?: string | null;
  /** MySQL / MariaDB only. */
  collation_name?: string | null;
  /** MySQL / MariaDB only. */
  column_comment?: string | null;
  /**
   * MySQL / MariaDB only: `PRI` for a column of the primary key, or, in a
   * table without one, of a unique index over NOT NULL columns.
   */
  column_key?: string | null;
  /** MySQL / MariaDB only: whether the table has a primary key. */
  has_primary_key?: number | string | null;
  /** PostgreSQL only: whether the column is in the primary key. */
  in_primary_key?: boolean;
  /** PostgreSQL only: `YES` for an identity column. */
  is_identity?: string | null;
  /** SQLite only: the column as `PRAGMA table_xinfo` reports it. */
  sqlite?: SqliteColumn;
}

const INHERITANCE = new InheritanceResolver();

/** Whether a column is in the primary key its table has. */
function isKeyColumn(column: DbColumnInfo): boolean {
  if (column.sqlite) return column.sqlite.primaryKey > 0;
  if (column.in_primary_key !== undefined) return column.in_primary_key;
  return column.column_key === "PRI" && Number(column.has_primary_key) > 0;
}

/** Whether the database fills a key column an INSERT leaves out. */
function isGeneratedKey(column: DbColumnInfo): boolean {
  // An INTEGER PRIMARY KEY is the rowid.
  if (column.sqlite) return /^integer$/i.test(column.sqlite.type);
  return (
    column.column_default != null ||
    column.is_identity === "YES" ||
    /auto_increment/i.test(column.extra ?? "")
  );
}

export interface SchemaDiffOptions {
  /**
   * If true, detect tables in DB that are not in the entity list and add them to dropTables.
   * Default: false (backward compatible — only detects add/alter/drop columns)
   *
   * No product path turns this on: `synchronize` never drops a table, and
   * `migrate:generate` never proposes one. It exists for callers that drive
   * `SchemaDiff` directly and can judge for themselves whether a table with no
   * entity is obsolete rather than merely owned by someone else.
   */
  detectDroppedTables?: boolean;
  /**
   * If true, report the `@ManyToMany` join tables missing from the database
   * in `addJoinTables`. `migrate:generate` turns it on; `synchronize` creates
   * its join tables in a pass of its own and leaves it off. The columns of an
   * existing join table are compared with the keys they reference either way.
   */
  detectJoinTables?: boolean;

  /**
   * If true, report in `addIndexes` the indexes the entities declare on a
   * table that already exists and that the database does not have, matched
   * by name: `@Index()`, `@Index([...])`, `@UniqueIndex`, `@FullTextIndex`,
   * `@JsonIndex` and the unique index of an owning `@OneToOne`.
   * `migrate:generate` turns it on; `synchronize` creates its indexes in a
   * pass of its own and leaves it off.
   *
   * It also reports in `dropIndexes`:
   * - an index no entity declares whose name is the one the naming strategy
   *   gives an index on its columns (`INDEX_`, `idx_`, `uq_` or `fts_` with
   *   the default strategy). Any other index the database has is left alone.
   * - an index an entity declares by name on other columns, or with other
   *   uniqueness, than the database has. It is in `addIndexes` too.
   * Expression indexes (PostgreSQL full-text, `@JsonIndex`, `expression`)
   * are not compared, nor are an index's `where`, `using` or `include`.
   */
  detectIndexes?: boolean;

  /**
   * If true, report in `addForeignKeys` the foreign key constraints of the
   * entities' relations that a table which already exists lacks, matched by
   * name, and in `alterForeignKeys` the ones it has with other `onDelete` /
   * `onUpdate` actions than the relation declares. A relation that declares
   * none means `NO ACTION`; MySQL / MariaDB treat `NO ACTION` and `RESTRICT`
   * alike, and so does the comparison there. On SQLite, which cannot add or
   * change a constraint without recreating the table, compared only under
   * {@link detectTableRebuilds}, by column and referenced table rather than by
   * name, since SQLite does not report a constraint's name.
   *
   * A constraint no entity declares is dropped when a declared one is on the
   * same columns and its name is the one the naming strategy gives it: the
   * relation referenced another table before. One named otherwise stays.
   *
   * `migrate:generate` turns it on; `synchronize` leaves it off.
   */
  detectForeignKeys?: boolean;

  /**
   * If true, compare the default of each column that declares
   * `@Column({ default })` with the one the database has, and report the
   * columns that differ in `alterDefaults`. A column that declares no
   * default is not compared, so a default the database has without the
   * entity declaring it stays; `default: null` drops it. Primary key and
   * auto-increment columns are not compared. On SQLite, which cannot change
   * a column's default without recreating the table, compared only under
   * {@link detectTableRebuilds}. `migrate:generate` turns it on;
   * `synchronize` leaves it off.
   *
   * See {@link defaultMatches} for how a default the server rewrote is
   * matched to the declared one.
   */
  detectDefaults?: boolean;

  /**
   * SQLite: if true, compare defaults and foreign keys as
   * {@link detectDefaults} and {@link detectForeignKeys} do on the other
   * dialects, and report in `rebuildTables` each existing table with a
   * change SQLite cannot make with ALTER TABLE: a column's type,
   * nullability or default, or a foreign key added or changed. A migration
   * recreates such a table. `migrate:generate` turns it on; `synchronize`
   * leaves it off.
   */
  detectTableRebuilds?: boolean;

  /**
   * Names the declared indexes and constraints for
   * {@link detectIndexes} / {@link detectForeignKeys}. Pass the one the
   * application runs with. Default: `DefaultNamingStrategy`.
   */
  namingStrategy?: NamingStrategy;

  /**
   * The connected driver's column definition builder — the single source of
   * truth for declared column types. Supplying it makes the diff's ADD/ALTER
   * COLUMN types identical to the ones CREATE TABLE renders on that exact
   * server version (MariaDB's native `UUID` vs MySQL's `CHAR(36)`, MySQL 5.6's
   * `LONGTEXT` vs 5.7's `JSON`, ...).
   *
   * Omitted, the diff builds a default builder for the dialect whose
   * capabilities are the conservative "works everywhere" set.
   */
  columnBuilder?: ColumnDefinitionBuilder;
}

/** A foreign key constraint as the catalog has it. */
interface DbForeignKey {
  name: string;
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
  /** `FOREIGN KEY (…) REFERENCES … ON DELETE … ON UPDATE …`. */
  definition: string;
  /** The columns it holds. */
  columns?: string[];
  referencedTable?: string;
  referencedColumns?: string[];
}

/** The foreign keys an existing table has; SQLite reports no names. */
interface FoundForeignKeys {
  /** The entities mapped to the table. */
  entities: ClazzType<any>[];
  tableName: string;
  pin: { schema?: string };
  /** The schema the table was looked up in. */
  schema: string;
  keys: Array<Omit<DbForeignKey, "name" | "onDelete" | "onUpdate"> & { name?: string }>;
}

/** A SQLite identifier as a quoted PRAGMA argument; PRAGMA binds nothing. */
function sqliteQuote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** An `on_delete` / `on_update` value of SQLite's `PRAGMA foreign_key_list`. */
function sqliteAction(value: unknown): ReferentialAction {
  const action = String(value ?? "").toUpperCase();
  return (["CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT"] as const).find(
    (known) => known === action,
  ) ?? "NO ACTION";
}

/** Whether a SQLite foreign key is the one a relation declares. */
export function sqliteForeignKeyMatches(
  fk: Pick<SqliteForeignKey, "columns" | "referencedTable" | "referencedColumns">,
  declared: {
    columns: readonly string[];
    referencedTable: string;
    referencedColumns: readonly string[];
  },
): boolean {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return (
    fk.columns.length === declared.columns.length &&
    fk.columns.every((column, i) => same(column, declared.columns[i])) &&
    same(fk.referencedTable, declared.referencedTable) &&
    // A key that names no columns references the primary key.
    fk.referencedColumns.every(
      (to, i) => to === null || same(to, declared.referencedColumns[i] ?? ""),
    )
  );
}

/** A SQLite foreign key as a table constraint of CREATE TABLE. */
export function sqliteForeignKeyClause(fk: SqliteForeignKey): string {
  const list = (names: Array<string | null>) =>
    names.map((name) => sqliteQuote(name ?? "")).join(", ");
  const to = fk.referencedColumns.every((name) => name === null)
    ? ""
    : ` (${list(fk.referencedColumns)})`;
  return `FOREIGN KEY (${list(fk.columns)}) REFERENCES ${sqliteQuote(fk.referencedTable)}${to} ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`;
}

/** `pg_constraint.confdeltype` / `confupdtype`. */
const PG_ACTIONS: Record<string, ReferentialAction> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

/** A `DELETE_RULE` / `UPDATE_RULE` value of MySQL's catalog. */
function mySqlAction(rule: unknown): ReferentialAction {
  const action = String(rule ?? "").toUpperCase();
  return (["CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT"] as const).find(
    (known) => known === action,
  ) ?? "NO ACTION";
}

/**
 * Whether two referential actions are the same. MySQL and MariaDB check a
 * foreign key at once either way, so `NO ACTION` and `RESTRICT` are one
 * there; MariaDB reports an action left out as `RESTRICT`.
 */
function sameAction(
  declared: ReferentialAction,
  current: ReferentialAction,
  dialect: SchemaDialect,
): boolean {
  if (declared === current) return true;
  const strict = (action: ReferentialAction) =>
    action === "NO ACTION" || action === "RESTRICT";
  return dialect === "mysql" && strict(declared) && strict(current);
}

interface QueryRunner {
  query: (sql: string | import("sql-template-tag").Sql) => Promise<any>;
}

/** Character types whose declared width the diff compares against the DB. */
const CHARACTER_TYPES = new Set([
  "CHAR",
  "VARCHAR",
  "CHARACTER",
  "CHARACTER VARYING",
  "NCHAR",
  "NVARCHAR",
  "BINARY",
  "VARBINARY",
]);

/**
 * The column type an ADD / ALTER COLUMN statement spells for `col`: its
 * `columnType`, with the declared length or precision reattached when the
 * type carries none (a hand-built diff may give a bare `VARCHAR` plus 255).
 * A length goes only on a character type — the decorator gives `int` and
 * `boolean` a length (a MySQL display width) that CREATE TABLE never
 * renders, and PostgreSQL rejects `INTEGER(11)` / `BOOLEAN(1)`.
 */
export function withDeclaredSize(
  type: string,
  col: Pick<ColumnChange, "expectedLength" | "expectedPrecision" | "expectedScale">,
): string {
  if (type.includes("(")) return type;
  if (col.expectedLength && CHARACTER_TYPES.has(type.trim().toUpperCase())) {
    return `${type}(${col.expectedLength})`;
  }
  if (col.expectedPrecision) {
    const scale =
      col.expectedScale !== undefined && col.expectedScale !== null
        ? `,${col.expectedScale}`
        : "";
    return `${type}(${col.expectedPrecision}${scale})`;
  }
  return type;
}

const TYPE_KINDS = [
  /^(TINYINT|SMALLINT|MEDIUMINT|INT|BIGINT|DECIMAL|FLOAT|DOUBLE)$/,
  /^(CHAR|VARCHAR)$/,
  /^(TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT)$/,
  /^(DATETIME|TIMESTAMP)$/,
];

/**
 * Whether a MySQL column that changes from one type to the other can keep its
 * default. A default of another kind may not suit the new type, and MySQL
 * takes no literal default for `TEXT`.
 */
function sameKindOfType(from: string, to: string): boolean {
  return from === to || TYPE_KINDS.some((kind) => kind.test(from) && kind.test(to));
}

/**
 * PostgreSQL: gives the sequence of a serial column the column's new integer
 * type. An `integer` sequence ends at 2147483647 whatever the column holds.
 */
export function alterSequenceSql(col: ColumnChange, type: string): string[] {
  return col.currentSequence && /^(SMALLINT|INTEGER|BIGINT)$/i.test(type)
    ? [`ALTER SEQUENCE ${col.currentSequence} AS ${type}`]
    : [];
}

/**
 * A join table's column, declared with the type of the primary key it
 * references, as CREATE TABLE writes it. None for an enum key, whose type
 * would be named after the column.
 */
function joinTableColumn(name: string, referenced: ClazzType<any>): EntityColumnDef[] {
  const key = collectEntityColumns(referenced).find((c) => c.options.primary)?.options;
  if (!key?.type || key.type === "enum" || key.type === "array") return [];
  const { type, length, precision, scale } = key;
  const sized = type === "varchar" || type === "char";
  return [
    {
      name,
      options: { type, ...(sized ? { length } : {}), precision, scale, primary: true } as ColumnOption,
    },
  ];
}

const POSTGRES_INTEGERS = ["SMALLINT", "INTEGER", "BIGINT"];

/**
 * Whether a join column that is wider than its key can stay as it is. Both
 * servers let a longer string reference a shorter one; PostgreSQL also takes
 * `text` for a string, and a wider integer.
 */
function holdsEveryKey(
  dbCol: DbColumnInfo,
  keyType: string,
  keyLength: number | null,
  dialect: SchemaDialect,
): boolean {
  const type = dbCol.data_type
    .toUpperCase()
    .replace(/^CHARACTER VARYING$/, "VARCHAR")
    .replace(/^CHARACTER$/, "CHAR");
  if (dialect === "postgres") {
    const width = POSTGRES_INTEGERS.indexOf(keyType);
    if (width >= 0) return POSTGRES_INTEGERS.indexOf(type) >= width;
    if (keyType === "VARCHAR" && type === "TEXT") return true;
  }
  const length = dbCol.character_maximum_length;
  const sameKind = type === keyType || (keyType === "CHAR" && type === "VARCHAR");
  return sameKind && keyLength !== null && length != null && Number(length) >= keyLength;
}

/**
 * {@link holdsEveryKey} for the join column of a relation that references
 * another column than the primary key. Earlier versions created it with the
 * type of the key, so a wider one that works is not narrowed. A CHAR serves
 * for a VARCHAR too: that is what a uuid key left on MySQL.
 */
function holdsReferenced(
  dbCol: DbColumnInfo,
  type: string,
  length: number | null,
  dialect: SchemaDialect,
): boolean {
  if (holdsEveryKey(dbCol, type, length, dialect)) return true;
  const actual = dbCol.character_maximum_length;
  // Without a length, PostgreSQL limits neither of these.
  if (dialect === "postgres" && !actual && /^(TEXT|VARCHAR|CHARACTER VARYING)$/i.test(dbCol.data_type)) {
    return type === "VARCHAR" || type === "CHAR";
  }
  if (!length || !actual || Number(actual) < length) return false;
  if (dialect !== "sqlite") return type === "VARCHAR" && /^CHAR(ACTER)?$/i.test(dbCol.data_type);
  return [type, dbCol.data_type].every((t) => sqliteStorageToken(stripTypeArguments(t)) === "TEXT");
}

/** The sequence in a PostgreSQL default `nextval('…'::regclass)`. */
function serialSequence(columnDefault: string | null | undefined): {
  currentSequence?: string;
} {
  const match = /^nextval\(\s*'((?:[^']|'')+)'::regclass\s*\)$/i.exec(columnDefault?.trim() ?? "");
  return match ? { currentSequence: match[1].replace(/''/g, "'") } : {};
}

/** `CHAR(36)` → `CHAR`, `NUMERIC(10, 2)` → `NUMERIC`, `TEXT[]` → `TEXT`. */
function stripTypeArguments(type: string): string {
  const paren = type.indexOf("(");
  const base = paren === -1 ? type : type.slice(0, paren);
  return base.replace(/\[\s*\]\s*$/, "").trim().toUpperCase();
}

/** Whether a virtual table such as FTS5 has the column by itself (`rank`). It cannot be changed. */
function isAddedByModule(column: DbColumnInfo): boolean {
  return column.sqlite?.hidden === 1;
}

/**
 * SQLite stores by affinity, so a column declared `VARCHAR(36)` is reported by
 * `PRAGMA table_xinfo` exactly as written and is the same storage as `TEXT`.
 * Reducing the declared type to its storage token keeps the comparison at the
 * level SQLite actually enforces — a `VARCHAR`/`TEXT` difference is not drift.
 */
function sqliteStorageToken(bare: string): string {
  if (
    ["TEXT", "VARCHAR", "CHAR", "CHARACTER", "LONGTEXT", "NVARCHAR", "CLOB", "UUID"].includes(
      bare,
    )
  ) {
    return "TEXT";
  }
  if (["INTEGER", "INT", "TINYINT", "BOOLEAN"].includes(bare)) return "INTEGER";
  // BIGINT keeps its own token: the declared type is what tells the connector
  // to read the column with safe integers (SqliteSafeIntegers), so it is not
  // folded into INTEGER even though the affinity is the same.
  if (bare === "BIGINT") return "BIGINT";
  if (["REAL", "FLOAT", "DOUBLE"].includes(bare)) return "REAL";
  // `decimal` is declared NUMERIC(p, s): NUMERIC affinity, not REAL.
  if (["NUMERIC", "DECIMAL"].includes(bare)) return "NUMERIC";
  return bare;
}

/**
 * The INFORMATION_SCHEMA token for a declared type. PostgreSQL reports its
 * named types indirectly — an enum column as `USER-DEFINED` and an array
 * column as `ARRAY` — so those two are resolved from the entity option rather
 * than from the DDL spelling.
 */
function comparisonToken(
  option: ColumnOption,
  ddl: string,
  dialect: SchemaDialect,
): string {
  if (dialect === "postgres") {
    if (option.type === "enum") return "USER-DEFINED";
    if (option.type === "array") return "ARRAY";
  }
  const bare = stripTypeArguments(ddl);
  return dialect === "sqlite" ? sqliteStorageToken(bare) : bare;
}

/** What a backslash escape in a MySQL `COLUMN_TYPE` literal stands for. */
const MYSQL_ESCAPES: Record<string, string> = {
  "0": "\0",
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  Z: "\x1a",
};

/**
 * The values of a MySQL / MariaDB ENUM column, in order, read from its
 * `COLUMN_TYPE` (`enum('a','it''s','back\\slash')`). The server spells each
 * value as a string literal there: a quote is doubled and a backslash starts
 * an escape. Undefined when the column is not an ENUM.
 */
export function parseMySqlEnumValues(
  columnType: string | null | undefined,
): string[] | undefined {
  if (!columnType) return undefined;
  const match = /^enum\s*\(([\s\S]*)\)$/i.exec(columnType.trim());
  if (!match) return undefined;

  const body = match[1];
  const values: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== "'") {
      i++; // the comma between two values
      continue;
    }
    i++;
    let value = "";
    while (i < body.length) {
      const ch = body[i];
      if (ch === "\\" && i + 1 < body.length) {
        const next = body[i + 1];
        value += MYSQL_ESCAPES[next] ?? next;
        i += 2;
      } else if (ch === "'" && body[i + 1] === "'") {
        value += "'";
        i += 2;
      } else if (ch === "'") {
        i++;
        break;
      } else {
        value += ch;
        i++;
      }
    }
    values.push(value);
  }
  return values;
}

/**
 * An ENUM value as MySQL stores it in the column definition: CREATE TABLE
 * and ALTER TABLE drop trailing spaces from each value.
 */
export function storedMySqlEnumValue(value: string): string {
  return value.replace(/ +$/, "");
}

/**
 * Whether the values an entity declares for a MySQL ENUM column differ from
 * the ones the database column holds. Order counts: it is the order
 * `ORDER BY` sorts the column in, and the order CREATE TABLE would give it.
 */
function mySqlEnumValuesChanged(
  declared: string[] | undefined,
  current: string[] | undefined,
): boolean {
  if (!declared || declared.length === 0 || !current) return false;
  if (declared.length !== current.length) return true;
  return declared.some((value, i) => storedMySqlEnumValue(value) !== current[i]);
}

/**
 * The width the entity declares for a column: the explicit `length` option, or
 * the one baked into the dialect type when the option is absent (MySQL and
 * SQLite render `uuid` as `CHAR(36)` / `VARCHAR(36)`). Without the second
 * case a column that the pre-#T1-3 ADD COLUMN path created as `CHAR(1)` would
 * never be reported as drifted, so the truncated column would stay.
 */
function declaredLength(option: ColumnOption, ddl: string): number | null {
  if (option.length !== undefined && option.length !== null && option.length > 0) {
    return option.length;
  }
  const match = /^([A-Za-z][A-Za-z ]*)\((\d+)\)$/.exec(ddl.trim());
  if (!match) return null;
  return CHARACTER_TYPES.has(match[1].trim().toUpperCase())
    ? Number(match[2])
    : null;
}

/**
 * Compares entity metadata with the database's INFORMATION_SCHEMA to produce a schema diff.
 */
export class SchemaDiff {
  /**
   * Extracts the desired schema from the entity metadata,
   * compares it against the database's INFORMATION_SCHEMA, and returns the diff.
   */
  async diff(
    entities: ClazzType<any>[],
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
    schema?: string,
    options?: SchemaDiffOptions,
  ): Promise<SchemaDiffResult> {
    const result: SchemaDiffResult = {
      addTables: [],
      dropTables: [],
      addColumns: [],
      dropColumns: [],
      alterColumns: [],
      renamedColumns: [],
      renameCandidates: [],
      enumChanges: [],
      addComputedColumns: [],
    };

    const entityTableNames = new Set<string>();

    // One entry per table: a SINGLE_TABLE child is compared as its root's
    // table, which holds the whole hierarchy.
    const declaredEntities = entities;
    entities = [...new Set(entities.map((entity) => tableOwnerEntity(entity)))];

    // Declared column types come from the driver's own column builder, so the
    // ALTER/ADD this diff proposes is spelled exactly like the CREATE TABLE
    // the same entity would produce on this server version.
    const columnBuilder =
      options?.columnBuilder ?? createColumnDefinitionBuilder(dialect, schema);

    // Index and constraint names come from the generator that writes their
    // DDL, so a name compared here is the name the migration creates.
    // SQLite makes these changes only by recreating the table.
    const sqliteRebuilds =
      options?.detectTableRebuilds === true && dialect === "sqlite";
    const detectForeignKeys =
      options?.detectForeignKeys === true &&
      (dialect !== "sqlite" || sqliteRebuilds);
    const tableObjects =
      options?.detectIndexes || detectForeignKeys
        ? {
            generator: new SchemaGenerator({
              dialect,
              namingStrategy: options?.namingStrategy,
            }),
            namingStrategy: options?.namingStrategy ?? new DefaultNamingStrategy(),
            indexes: options?.detectIndexes === true,
            foreignKeys: detectForeignKeys,
            foundForeignKeys: [] as FoundForeignKeys[],
          }
        : undefined;
    if (tableObjects?.indexes) {
      result.addIndexes = [];
      result.dropIndexes = [];
    }
    if (tableObjects?.foreignKeys) {
      result.addForeignKeys = [];
      result.alterForeignKeys = [];
      result.dropForeignKeys = [];
    }

    const detectDefaults =
      options?.detectDefaults === true && (dialect !== "sqlite" || sqliteRebuilds);
    if (detectDefaults) result.alterDefaults = [];
    const readDefault = async (dbCol: DbColumnInfo): Promise<CatalogDefault> => {
      if (dialect === "postgres") return readPostgresDefault(dbCol.column_default);
      if (dialect === "sqlite") return readSqliteDefault(dbCol.column_default);
      // MySQL and MariaDB spell COLUMN_DEFAULT differently.
      const mariaDb = await this.isMariaDb(queryRunner);
      return readMySqlDefault(dbCol.column_default, dbCol.extra, dbCol.column_type, mariaDb);
    };

    // PostgreSQL column names are case-sensitive once quoted, as the ORM always
    // writes them: `userName` in the database is not the declared `username`.
    // MySQL and SQLite resolve either spelling to the same column.
    const nameKey = (name: string): string =>
      dialect === "postgres" ? name : name.toLowerCase();
    // Compares a renamed column with what the database has under its old name.
    const compareRenamed = new Map<string, (rename: RenamedColumn) => Promise<void>>();
    const comparePrimaryKeys: Array<() => Promise<void>> = [];

    /** What compares the columns of one table, for which it keeps what it has read. */
    const columnComparison = (tableName: string, pin: { schema?: string }) => {
      /** What the entity declares for a column, in the diff's terms. */
      const declare = (col: EntityColumnDef) => {
        const declared = this.declareColumnType(
          col.options,
          tableName,
          col.name ?? "unknown",
          dialect,
          columnBuilder,
        );
        // Length/precision must not be appended after `[]` or after a named
        // enum type ("TEXT[](255)" / `"public"."x_enum"(255)` are both
        // invalid), so those columns report none.
        return {
          declared,
          expectedLength: declared.namedType ? null : declared.length,
          expectedPrecision: declared.namedType
            ? null
            : (col.options?.precision ?? null),
          expectedScale: declared.namedType ? null : (col.options?.scale ?? null),
        };
      };

      // Asked once, when a text column changes.
      let collation: Promise<string | undefined> | undefined;
      const tableCollation = () =>
        (collation ??= this.mySqlTableCollation(queryRunner, tableName));
      let checks: Promise<Map<string, string>> | undefined;
      const columnCheck = async (
        dbCol: DbColumnInfo,
        colName: string,
      ): Promise<{ check?: string }> => {
        // A JSON column's json_valid() comes and goes with the type.
        if (dbCol.data_type === "json" || !(await this.isMariaDb(queryRunner))) return {};
        checks ??= readMariaDbColumnChecks((query) => queryRunner.query(query), tableName);
        const check = (await checks).get(dbCol.column_name);
        // The server renamed the column in it when the column was renamed.
        return check
          ? { check: check.split(`\`${dbCol.column_name}\``).join(`\`${colName}\``) }
          : {};
      };

      /** Lists what differs between a declared column and the database's. */
      const compareColumn = async (col: EntityColumnDef, dbCol: DbColumnInfo): Promise<void> => {
        const colName = col.name ?? "unknown";
        const actualType = dbCol.data_type.toUpperCase();
        const expected = declare(col);
        if (
          col.holdsOther &&
          holdsReferenced(dbCol, expected.declared.compare, expected.expectedLength, dialect)
        ) {
          expected.declared = { ...expected.declared, ddl: actualType, compare: actualType };
          expected.expectedLength = dbCol.character_maximum_length ?? null;
        }
        const { declared, expectedLength, expectedPrecision, expectedScale } = expected;
        const expectedType = declared.compare;

        // Expected nullability mirrors the CREATE path exactly
        // (BaseColumnDefinitionBuilder: `option.nullable ? NULL : NOT NULL`),
        // so a schema freshly created by this ORM never reports a spurious
        // nullability diff. `is_nullable` is normalized to "YES"/"NO" across
        // all three dialects by getDbColumns().
        const expectedNullable = col.options?.nullable ?? false;
        const dbNullable =
          (dbCol.is_nullable ?? "").toString().toUpperCase() === "YES";
        // MySQL carries an ENUM's values in the column type itself, so
        // they are compared here; PostgreSQL keeps them in a named type,
        // which detectEnumChanges() compares.
        const currentEnumValues =
          dialect === "mysql"
            ? parseMySqlEnumValues(dbCol.column_type)
            : undefined;
        const currentDefault = detectDefaults
          ? await readDefault(dbCol)
          : undefined;

        const types = {
          columnType: declared.ddl,
          comparisonType: declared.compare,
          currentType: dbCol.data_type,
        };
        const converts =
          dialect === "postgres" &&
          !this.typesMatch(expectedType, actualType, dialect) &&
          convertsValues({ tableName, columnName: colName, ...types });
        const defaultValue =
          col.options?.default === undefined && converts
            ? generatedKeyDefault(col.options, dbCol.column_default)
            : col.options?.default;

        const alter = async (typeChanged: boolean): Promise<ColumnChange> => ({
          tableName,
          ...pin,
          columnName: colName,
          ...types,
          ...(dbCol.column_type
            ? { currentColumnType: dbCol.column_type }
            : {}),
          ...(currentEnumValues ? { currentEnumValues } : {}),
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          // Read without `detectDefaults` too where changing the type replaces
          // the default: a PostgreSQL USING conversion, which has to drop even
          // a DEFAULT NULL, and MySQL's MODIFY COLUMN.
          ...(converts
            ? { currentDefault: dbCol.column_default ?? null }
            : currentDefault
              ? { currentDefault: currentDefault.sql ?? null }
              : dialect === "mysql"
                ? {
                    [!typeChanged || sameKindOfType(actualType, expectedType)
                      ? "currentDefault"
                      : "previousDefault"]: (await readDefault(dbCol)).sql ?? null,
                  }
                : {}),
          ...(dialect === "mysql"
            ? {
                currentExtras: {
                  ...readMySqlColumnExtras(
                    dbCol,
                    dbCol.collation_name ? await tableCollation() : undefined,
                  ),
                  ...(await columnCheck(dbCol, colName)),
                },
              }
            : {}),
          ...(col.options?.autoIncrement ? { autoIncrement: true } : {}),
          ...(dialect === "postgres" ? serialSequence(dbCol.column_default) : {}),
          // Carry the declared nullability — MySQL's MODIFY COLUMN restates
          // the whole definition, so omitting this silently drops NOT NULL.
          nullable: expectedNullable,
          currentNullable: dbNullable,
          ...(typeChanged ? {} : { typeChanged: false }),
          expectedLength,
          actualLength: dbCol.character_maximum_length ?? null,
          expectedPrecision,
          actualPrecision: dbCol.numeric_precision ?? null,
          expectedScale,
          actualScale: dbCol.numeric_scale ?? null,
          enumValues: col.options?.enumValues,
        });

        const alterCount = result.alterColumns.length;
        if (!this.typesMatch(expectedType, actualType, dialect)) {
          result.alterColumns.push(await alter(true));
        } else if (!this.lengthsMatch(expectedLength, col.options, dbCol)) {
          // Types match but length/precision differs
          result.alterColumns.push(await alter(true));
        } else if (
          mySqlEnumValuesChanged(col.options?.enumValues, currentEnumValues)
        ) {
          // Both are ENUM, but the value list changed.
          result.alterColumns.push(await alter(true));
        } else if (expectedNullable !== dbNullable && !col.options?.primary) {
          // Type and length match, but nullability drifted — emit a
          // nullability-only alter. Primary-key columns are skipped: their
          // nullability is structurally fixed and dialect-quirky (SQLite's
          // `INTEGER PRIMARY KEY` reports notnull=0 / is_nullable="YES").
          // `typeChanged: false` tells the generators to skip the TYPE rewrite
          // and emit only `SET/DROP NOT NULL` (Postgres) or restate the column
          // via `MODIFY COLUMN` (MySQL).
          result.alterColumns.push(await alter(false));
        }

        // MySQL's MODIFY COLUMN above already writes the declared default, and
        // so does a PostgreSQL change that converts the values.
        const declaredDefault = col.options?.default;
        if (
          currentDefault &&
          declaredDefault !== undefined &&
          !col.options?.primary &&
          !col.options?.autoIncrement &&
          !col.options?.generationStrategy &&
          !((dialect === "mysql" || converts) && result.alterColumns.length > alterCount) &&
          !defaultMatches(declaredDefault, currentDefault)
        ) {
          result.alterDefaults!.push({
            tableName,
            ...pin,
            columnName: colName,
            defaultValue: declaredDefault,
            ...(currentDefault.sql !== undefined
              ? { currentDefault: currentDefault.sql }
              : {}),
            ...(dialect === "mysql" ? { nullable: dbNullable } : {}),
          });
        }
      };

      return { declare, compareColumn };
    };

    // PostgreSQL: by table, the type of each column that is not built in.
    const namedTypes = new Map<string, Map<string, string>>();
    const existingSqliteTables = new Map<
      string,
      { entity: ClazzType<any>; dbColumns: DbColumnInfo[] }
    >();
    for (const mapped of this.entitiesByTable(entities, dialect, schema)) {
      // Compared once: what one of the table's entities declares is neither
      // missing nor left over for another.
      if (mapped.length > 1) (result.sharedTables ??= []).push(mapped);
      const [entity] = mapped;
      const tableName = this.getTableName(entity);
      entityTableNames.add(tableName.toLowerCase());
      const entityColumns = mergeTableColumns(mapped, dialect);
      // An entity pinned via `@Entity({ schema })` is introspected in its own
      // schema, and every change on it carries that schema so
      // migrate:generate can qualify the ALTER/DROP the way CREATE TABLE
      // already is. Enum types stay in the default schema (see
      // the column builder's schema). PostgreSQL only — the other dialects
      // have no schema.
      const pinnedSchema =
        dialect === "postgres" ? getEntitySchema(entity) : undefined;
      const pin = pinnedSchema ? { schema: pinnedSchema } : {};
      const dbColumns = await this.getDbColumns(
        queryRunner,
        tableName,
        dialect,
        pinnedSchema ?? schema,
      );

      if (dbColumns.length === 0) {
        // Table does not exist in DB — needs to be created
        result.addTables.push(tableName);
        if (!result.addTableEntityMap) result.addTableEntityMap = {};
        result.addTableEntityMap[tableName] = entity;
        continue;
      }

      const dbColumnMap = new Map<string, DbColumnInfo>();
      for (const col of dbColumns) {
        dbColumnMap.set(nameKey(col.column_name), col);
      }
      if (sqliteRebuilds) existingSqliteTables.set(tableName, { entity, dbColumns });
      if (dialect === "postgres") {
        namedTypes.set(
          tableName,
          new Map(
            dbColumns
              .filter((c) => c.udt_name && c.udt_schema === (schema ?? "public"))
              .map((c) => [c.column_name, c.udt_name!]),
          ),
        );
      }

      const entityColumnNames = new Set<string>();

      const { declare, compareColumn } = columnComparison(tableName, pin);
      for (const col of entityColumns) {
        const colName = col.name ?? "unknown";
        entityColumnNames.add(nameKey(colName));
        const dbCol = dbColumnMap.get(nameKey(colName));
        if (dbCol) {
          if (!isAddedByModule(dbCol)) await compareColumn(col, dbCol);
          continue;
        }
        // Column exists in entity but not in DB — needs to be added
        const { declared, expectedLength, expectedPrecision, expectedScale } = declare(col);
        result.addColumns.push({
          tableName,
          ...pin,
          columnName: colName,
          columnType: declared.ddl,
          comparisonType: declared.compare,
          ...(col.options?.renamedFrom
            ? { renamedFrom: col.options.renamedFrom }
            : {}),
          ...(col.options?.default !== undefined
            ? { defaultValue: col.options.default }
            : {}),
          nullable: col.options?.nullable ?? false,
          expectedLength,
          expectedPrecision,
          expectedScale,
          enumValues: col.options?.enumValues,
        });
      }
      compareRenamed.set(tableName, async (rename) => {
        const col = entityColumns.find((c) => c.name === rename.newColumnName);
        const dbCol = dbColumnMap.get(nameKey(rename.oldColumnName));
        if (col && dbCol) await compareColumn(col, dbCol);
      });
      comparePrimaryKeys.push(() =>
        this.comparePrimaryKey(
          result,
          { entity, tableName, schema: pinnedSchema ?? schema },
          entityColumns,
          dbColumns,
          nameKey,
          queryRunner,
          dialect,
        ),
      );

      // @ComputedColumn handling: a generated column that already exists is
      // recognized as entity-owned (so the drop scan below never flags it —
      // before this, synchronize: true DROPPED migration-created generated
      // columns on MySQL/PostgreSQL). A missing one becomes an
      // addComputedColumns entry; an existing one is never type-compared
      // (expression drift is left to hand-written migrations).
      for (const cc of mergeComputedColumns(mapped)) {
        entityColumnNames.add(nameKey(cc.name));
        if (!dbColumnMap.has(nameKey(cc.name))) {
          result.addComputedColumns!.push({ tableName, ...pin, column: cc });
        }
      }

      // Check for columns in DB that are not in entity — candidates for drop
      for (const [dbColName, dbCol] of dbColumnMap) {
        if (!entityColumnNames.has(dbColName) && !isAddedByModule(dbCol)) {
          result.dropColumns.push({
            tableName,
            ...pin,
            columnName: dbCol.column_name,
            currentType: dbCol.data_type,
            actualLength: dbCol.character_maximum_length ?? null,
            actualPrecision: dbCol.numeric_precision ?? null,
            actualScale: dbCol.numeric_scale ?? null,
          });
        }
      }

      if (tableObjects) {
        await this.detectMissingTableObjects(
          result,
          mapped,
          tableName,
          pinnedSchema,
          pinnedSchema ?? schema,
          tableObjects,
          queryRunner,
          dialect,
        );
      }
    }

    // SQLite changes a type only by recreating the table, which is done for
    // the tables of entities alone.
    if (options?.detectJoinTables || dialect !== "sqlite") {
      const missing: JoinTableChange[] = [];
      for (const joinTable of this.declaredJoinTables(declaredEntities, dialect)) {
        const { tableName, ownerEntity, pin, columns } = joinTable;
        // Of a table that is an entity's too, the entity declares the columns.
        const isEntityTable = entityTableNames.has(tableName.toLowerCase());
        const ownerIsNew = result.addTables.includes(
          this.getTableName(tableOwnerEntity(ownerEntity)),
        );
        if (isEntityTable && !options?.detectJoinTables) continue;
        const dbColumns = ownerIsNew
          ? []
          : await this.getDbColumns(queryRunner, tableName, dialect, pin.schema ?? schema);
        if (dbColumns.length === 0) {
          missing.push({ tableName, ownerEntity });
          continue;
        }
        if (isEntityTable || dialect === "sqlite") continue;
        const { declare, compareColumn } = columnComparison(tableName, pin);
        for (const { name, options: declared } of columns) {
          const dbCol = dbColumns.find((c) => nameKey(c.column_name) === nameKey(name));
          if (!dbCol) continue;
          const key = declare({ name, options: declared });
          if (holdsEveryKey(dbCol, key.declared.compare, key.expectedLength, dialect)) continue;
          // The key decides the type only: whether a table the ORM did not
          // create takes NULL stays as it is.
          const nullable = String(dbCol.is_nullable).toUpperCase() === "YES";
          await compareColumn({ name, options: { ...declared, nullable } }, dbCol);
        }
      }
      if (options?.detectJoinTables) result.addJoinTables = missing;
    }

    // Detect column renames: match 1:1 add/drop pairs with same type per table
    this.detectRenames(result, dialect);
    // A renamed column may have changed in other ways too: its length, its
    // nullability, its default. Those changes run on its new name.
    for (const rename of result.renamedColumns ?? []) {
      await compareRenamed.get(rename.tableName)?.(rename);
    }
    result.primaryKeyDifferences = [];
    for (const compare of comparePrimaryKeys) await compare();

    if (tableObjects?.foreignKeys) {
      await this.detectReplacedForeignKeys(result, tableObjects, queryRunner, dialect);
    }

    if (dialect === "mysql" && result.alterColumns.some((c) => c.typeChanged !== false)) {
      const dropped = result.dropForeignKeys ?? [];
      const linked = linkColumnChanges(
        result.alterColumns,
        (await this.getJoinedForeignKeys(queryRunner, result.renamedColumns ?? [])).filter(
          (fk) =>
            !dropped.some(
              (change) =>
                change.constraintName === fk.name &&
                change.tableName.toLowerCase() === fk.tableName.toLowerCase(),
            ),
        ),
      );
      if (linked.length > 0) result.linkedColumns = linked;
    }

    // What is left in dropColumns now is really dropped.
    result.dropColumns = await this.planColumnDrops(result, queryRunner, dialect);

    // Detect ENUM changes (PostgreSQL only), once renames are known: a renamed
    // column keeps the type named after its old name.
    if (dialect === "postgres") {
      await this.detectEnumChanges(result, entities, namedTypes, queryRunner, schema);
    }

    if (sqliteRebuilds) {
      await this.detectSqliteRebuilds(result, existingSqliteTables, queryRunner);
      // A recreated table gets the declared key.
      result.primaryKeyDifferences = result.primaryKeyDifferences.filter(
        ({ tableName }) =>
          !result.rebuildTables!.some((rebuild) => rebuild.tableName === tableName),
      );
    }

    // Detect dropped tables (opt-in)
    if (options?.detectDroppedTables) {
      const dbTables = await this.getDbTables(queryRunner, dialect, schema);
      for (const dbTable of dbTables) {
        if (!entityTableNames.has(dbTable.toLowerCase())) {
          result.dropTables.push(dbTable);
        }
      }
    }

    return result;
  }

  /**
   * Adds to `addIndexes` / `addForeignKeys` what the entities declare on an
   * existing table that the database lacks, compared by name the way the
   * catalog stores it (see {@link catalogName}), and to `dropIndexes` the
   * indexes {@link SchemaDiffOptions.detectIndexes} describes.
   */
  private async detectMissingTableObjects(
    result: SchemaDiffResult,
    mapped: ClazzType<any>[],
    tableName: string,
    pinnedSchema: string | undefined,
    lookupSchema: string | undefined,
    tableObjects: {
      generator: SchemaGenerator;
      namingStrategy: NamingStrategy;
      indexes: boolean;
      foreignKeys: boolean;
      foundForeignKeys: FoundForeignKeys[];
    },
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
  ): Promise<void> {
    const pin = pinnedSchema ? { schema: pinnedSchema } : {};
    const [entity] = mapped;

    if (tableObjects.indexes) {
      const dbIndexes = await this.getDbIndexes(
        queryRunner,
        tableName,
        dialect,
        lookupSchema,
      );
      const inDb = new Map(
        dbIndexes.map((index) => [catalogName(index.name, dialect), index]),
      );
      const declared = new Set<string>();
      const drop = (index: DbIndex, reason: IndexDropChange["reason"]) =>
        result.dropIndexes!.push({
          tableName,
          ...pin,
          indexName: index.name,
          reason,
          columns: index.columns!,
          definition: index.definition!,
          entity,
        });

      for (const declaring of mapped.flatMap(tableIndexEntities)) {
        for (const def of tableObjects.generator.generateIndexDefs(declaring)) {
          const key = catalogName(def.name, dialect);
          // A SINGLE_TABLE child sees the indexes its root declares too, and
          // two entities of one table may declare the same.
          if (declared.has(key)) continue;
          declared.add(key);
          const current = inDb.get(key);
          if (current) {
            if (!this.indexRedefined(def, current, dialect)) continue;
            drop(current, "redefined");
          }
          result.addIndexes!.push({
            tableName,
            ...pin,
            indexName: def.name,
            entity: declaring,
          });
        }
      }

      for (const index of dbIndexes) {
        if (declared.has(catalogName(index.name, dialect))) continue;
        if (!this.droppable(index)) continue;
        if (
          !this.namedByStrategy(index, tableName, tableObjects.namingStrategy, dialect)
        ) {
          continue;
        }
        drop(index, "removed");
      }
    }

    if (tableObjects.foreignKeys && dialect === "sqlite") {
      const found = await this.getSqliteForeignKeys(queryRunner, tableName);
      this.compareSqliteForeignKeys(
        result,
        mapped,
        tableName,
        tableObjects.generator,
        found,
      );
      tableObjects.foundForeignKeys.push({
        entities: mapped,
        tableName,
        pin,
        schema: "",
        keys: found.map((fk) => ({
          columns: fk.columns,
          referencedTable: fk.referencedTable,
          definition: sqliteForeignKeyClause(fk),
        })),
      });
    } else if (tableObjects.foreignKeys) {
      const found = await this.getDbForeignKeys(
        queryRunner,
        tableName,
        dialect,
        lookupSchema,
      );
      tableObjects.foundForeignKeys.push({
        entities: mapped,
        tableName,
        pin,
        schema: lookupSchema ?? "public",
        keys: found,
      });
      const existing = new Map<string, DbForeignKey | undefined>(
        found.map((fk) => [catalogName(fk.name, dialect), fk]),
      );
      const defs = mapped.flatMap((declaring) =>
        tableObjects.generator
          .generateForeignKeyDefs(declaring)
          .map((def) => ({ def, declaring })),
      );
      const comparedWith = new Map<string, ClazzType<any>>();
      for (const { def, declaring } of defs) {
        const key = catalogName(def.name, dialect);
        // Of a constraint that two entities declare, the first counts.
        if ((comparedWith.get(key) ?? declaring) !== declaring) continue;
        comparedWith.set(key, declaring);
        if (existing.has(key)) {
          const current = existing.get(key);
          if (
            current &&
            def.actions &&
            !(
              sameAction(def.actions.onDelete, current.onDelete, dialect) &&
              sameAction(def.actions.onUpdate, current.onUpdate, dialect)
            )
          ) {
            result.alterForeignKeys!.push({
              tableName,
              ...pin,
              constraintName: def.name,
              current: { onDelete: current.onDelete, onUpdate: current.onUpdate },
              definition: current.definition,
              entity: declaring,
            });
          }
          continue;
        }
        existing.set(key, undefined);
        result.addForeignKeys!.push({
          tableName,
          ...pin,
          constraintName: def.name,
          entity: declaring,
        });
      }
    }
  }

  /**
   * SQLite reports no constraint names, so a declared foreign key is matched
   * to one the table has by its column and the table and column it
   * references. A missing one goes to `addForeignKeys`, one with other
   * actions to `alterForeignKeys`; a migration recreates the table for both.
   */
  private compareSqliteForeignKeys(
    result: SchemaDiffResult,
    mapped: ClazzType<any>[],
    tableName: string,
    generator: SchemaGenerator,
    existing: SqliteForeignKey[],
  ): void {
    const comparedWith = new Map<string, ClazzType<any>>();
    const declared = mapped.flatMap((entity) =>
      generator.declaredForeignKeys(entity).map((fk) => ({ ...fk, entity })),
    );
    for (const { entity, ...fk } of declared) {
      if ((comparedWith.get(fk.name) ?? entity) !== entity) continue;
      comparedWith.set(fk.name, entity);
      const current = existing.find((candidate) => sqliteForeignKeyMatches(candidate, fk));
      if (!current) {
        result.addForeignKeys!.push({ tableName, constraintName: fk.name, entity });
        continue;
      }
      if (current.onDelete === fk.onDelete && current.onUpdate === fk.onUpdate) continue;
      result.alterForeignKeys!.push({
        tableName,
        constraintName: fk.name,
        current: { onDelete: current.onDelete, onUpdate: current.onUpdate },
        definition: sqliteForeignKeyClause(current),
        entity,
      });
    }
  }

  /**
   * Adds to `dropForeignKeys` the constraints a declared one takes the place
   * of. The default name of a constraint holds the table it references, so a
   * relation that references another table declares a new one, and with the
   * old one left in place a row has to satisfy both. A constraint that keeps
   * its name, such as one that references another column of the same table,
   * is dropped and added again.
   *
   * Runs once the renamed columns are known: the catalog has the old names.
   */
  private async detectReplacedForeignKeys(
    result: SchemaDiffResult,
    tableObjects: {
      generator: SchemaGenerator;
      namingStrategy: NamingStrategy;
      foundForeignKeys: FoundForeignKeys[];
    },
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
  ): Promise<void> {
    const same = (a: string, b: string) =>
      dialect === "postgres" ? a === b : a.toLowerCase() === b.toLowerCase();
    const sameColumns = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((column, i) => same(column, b[i]));
    const renamed = (tableName: string, columns: readonly string[]) =>
      columns.map(
        (column) =>
          (result.renamedColumns ?? []).find(
            (rename) => same(rename.tableName, tableName) && same(rename.oldColumnName, column),
          )?.newColumnName ?? column,
      );

    for (const { tableName, keys, entities, pin } of tableObjects.foundForeignKeys) {
      const declared = entities.flatMap((entity) =>
        tableObjects.generator
          .declaredForeignKeys(entity)
          .map((key) => ({ ...key, change: { tableName, ...pin, entity } })),
      );
      let createTable: string | undefined;
      for (const { name, columns, referencedTable, referencedColumns, definition } of keys) {
        if (!columns || !referencedTable) continue;
        const byStrategy = tableObjects.namingStrategy.foreignKeyName(
          tableName,
          columns.join("_"),
          referencedTable,
        );
        const constraintName = name ?? byStrategy;
        const isNamed = (other: string) =>
          catalogName(other, dialect) === catalogName(constraintName, dialect);
        // A naming strategy may leave the referenced table out of the name.
        const isDeclared = declared.some(
          (key) =>
            isNamed(key.name) &&
            same(referencedTable, key.referencedTable) &&
            (!referencedColumns ||
              sameColumns(renamed(referencedTable, referencedColumns), key.referencedColumns)),
        );
        if (isDeclared) continue;
        const current = declared.find((key) => isNamed(key.name));
        const replacement =
          current ?? declared.find((key) => sameColumns(renamed(tableName, columns), key.columns));
        if (!replacement || !(current || isNamed(byStrategy))) continue;
        if (dialect === "sqlite") {
          createTable ??= await this.sqliteCreateTable(queryRunner, tableName);
          const clause = `CONSTRAINT ${sqliteQuote(constraintName)} FOREIGN KEY (${columns.map(sqliteQuote).join(", ")}) REFERENCES ${sqliteQuote(referencedTable)}`;
          if (!createTable.toLowerCase().includes(clause.toLowerCase())) continue;
        }

        result.dropForeignKeys!.push({
          ...replacement.change,
          constraintName,
          columns,
          referencedTable,
          replacedBy: replacement.name,
          definition,
        });
        if (current && dialect !== "sqlite") {
          result.alterForeignKeys = result.alterForeignKeys!.filter(
            (change) => change.tableName !== tableName || change.constraintName !== current.name,
          );
          result.addForeignKeys!.push({ ...current.change, constraintName: current.name });
        }
      }
    }
  }

  /**
   * Adds to `primaryKeyDifferences` when the table's primary key is not on
   * the declared columns, or when the database does not generate a key the
   * entity declares generated. A table without a primary key is left out: an
   * entity may be mapped to a view, which never has one.
   */
  private async comparePrimaryKey(
    result: SchemaDiffResult,
    table: { entity: ClazzType<any>; tableName: string; schema: string | undefined },
    entityColumns: ReadonlyArray<{ name: string; options: ColumnOption }>,
    dbColumns: DbColumnInfo[],
    nameKey: (name: string) => string,
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
  ): Promise<void> {
    const { entity, tableName } = table;
    const declared = entityColumns.filter((col) => col.options?.primary);
    const nameNow = (column: string) =>
      (result.renamedColumns ?? []).find(
        (rename) =>
          rename.tableName === tableName && nameKey(rename.oldColumnName) === nameKey(column),
      )?.newColumnName ?? column;
    const current = dbColumns
      .filter(isKeyColumn)
      .map((column) => ({ column, key: nameKey(nameNow(column.column_name)) }));
    if (current.length === 0 || declared.length === 0) return;

    const hasDeclared = declared.every((col) =>
      current.some(({ key }) => key === nameKey(col.name)),
    );
    const isDeclared = ({ key }: { key: string }) =>
      declared.some((col) => nameKey(col.name) === key);
    let columns: PrimaryKeyDifference["columns"] = "compatible";
    if (hasDeclared) {
      if (current.every(isDeclared)) columns = "same";
    } else if (current.some(isDeclared)) {
      // With only some of the declared columns, the key refuses rows that
      // differ in the others, whatever unique index there is.
      columns = "other";
    } else {
      const indexes = await this.getDbIndexes(queryRunner, tableName, dialect, table.schema);
      const isUnique = indexes.some(
        (index) =>
          index.unique &&
          index.columns?.length === declared.length &&
          index.columns.every((column) =>
            declared.some((col) => nameKey(col.name) === nameKey(nameNow(column))),
          ),
      );
      if (!isUnique) columns = "other";
    }

    const notGenerated = declared.find((col) => {
      if (!col.options?.autoIncrement) return false;
      const found = current.find(({ key }) => key === nameKey(col.name))?.column;
      if (!found || isGeneratedKey(found)) return false;
      // MySQL gets AUTO_INCREMENT together with a change of the type.
      return !result.alterColumns.some(
        (change) =>
          dialect === "mysql" &&
          change.typeChanged !== false &&
          change.tableName === tableName &&
          nameKey(change.columnName) === nameKey(col.name),
      );
    });
    // A row of a JOINED child takes the key of its root's row.
    const isReported =
      notGenerated !== undefined &&
      !(INHERITANCE.isChildEntity(entity) && INHERITANCE.getStrategy(entity) === "JOINED") &&
      !(await this.hasInsertTrigger(queryRunner, tableName, dialect, table.schema));
    if (columns === "same" && !isReported) return;
    result.primaryKeyDifferences!.push({
      tableName,
      entity,
      current: current.map(({ column }) => column.column_name),
      declared: declared.map((col) => col.name),
      columns,
      ...(isReported ? { notGenerated: notGenerated.name } : {}),
    });
  }

  /** Whether a trigger runs before an INSERT, which may fill the key. */
  private async hasInsertTrigger(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema: string | undefined,
  ): Promise<boolean> {
    if (dialect === "sqlite") return false;
    const rows = this.normalizeRows(
      await queryRunner.query(
        dialect === "mysql"
          ? sql`SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ${tableName} AND ACTION_TIMING = 'BEFORE' AND EVENT_MANIPULATION = 'INSERT'`
          : sql`SELECT trigger_name AS name FROM information_schema.triggers WHERE event_object_schema = ${schema ?? "public"} AND event_object_table = ${tableName} AND action_timing = 'BEFORE' AND event_manipulation = 'INSERT'`,
      ),
    );
    return rows.length > 0;
  }

  /** The CREATE TABLE statement of a SQLite table, or "" without one. */
  private async sqliteCreateTable(queryRunner: QueryRunner, tableName: string): Promise<string> {
    const [row] = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT sql AS definition FROM sqlite_master WHERE type = 'table' AND name = ${tableName} COLLATE NOCASE`,
      ),
    ) as any[];
    return String(row?.definition ?? "");
  }

  /** The foreign keys on a SQLite table, from `PRAGMA foreign_key_list`. */
  private async getSqliteForeignKeys(
    queryRunner: QueryRunner,
    tableName: string,
  ): Promise<SqliteForeignKey[]> {
    const rows = this.normalizeRows(
      await queryRunner.query(`PRAGMA foreign_key_list(${sqliteQuote(tableName)})`),
    ) as any[];
    const byId = new Map<number, SqliteForeignKey & { seq: number[] }>();
    for (const row of rows) {
      const id = Number(row.id);
      let fk = byId.get(id);
      if (!fk) {
        fk = {
          columns: [],
          referencedTable: String(row.table),
          referencedColumns: [],
          onDelete: sqliteAction(row.on_delete),
          onUpdate: sqliteAction(row.on_update),
          seq: [],
        };
        byId.set(id, fk);
      }
      fk.seq.push(Number(row.seq));
      fk.columns.push(String(row.from));
      fk.referencedColumns.push(typeof row.to === "string" ? row.to : null);
    }
    return [...byId.values()].map(({ seq, ...fk }) => {
      const order = seq.map((_, i) => i).sort((a, b) => seq[a] - seq[b]);
      return {
        ...fk,
        columns: order.map((i) => fk.columns[i]),
        referencedColumns: order.map((i) => fk.referencedColumns[i]),
      };
    });
  }

  /**
   * SQLite: adds to `rebuildTables` each existing table that has a change
   * SQLite cannot make with ALTER TABLE, with what the database has, and to
   * `rebuildViews` the database's views.
   */
  private async detectSqliteRebuilds(
    result: SchemaDiffResult,
    tables: ReadonlyMap<string, { entity: ClazzType<any>; dbColumns: DbColumnInfo[] }>,
    queryRunner: QueryRunner,
  ): Promise<void> {
    result.rebuildTables = [];
    const changed = new Set(
      [
        ...result.alterColumns,
        ...(result.alterDefaults ?? []),
        ...(result.addForeignKeys ?? []),
        ...(result.alterForeignKeys ?? []),
        ...(result.dropForeignKeys ?? []),
      ].map((change) => change.tableName),
    );
    for (const [tableName, { entity, dbColumns }] of tables) {
      if (!changed.has(tableName)) continue;
      const objects = this.normalizeRows(
        await queryRunner.query(
          sql`SELECT type, name, sql AS definition FROM sqlite_master WHERE tbl_name = ${tableName} AND type IN ('table', 'index', 'trigger') ORDER BY rowid`,
        ),
      ) as any[];
      const definitionOf = (type: string, name: string): string | undefined =>
        objects.find((row) => row.type === type && row.name === name)?.definition ?? undefined;
      const indexes: TableRebuild["indexes"] = [];
      const uniqueConstraints: string[][] = [];
      const list = this.normalizeRows(
        await queryRunner.query(`PRAGMA index_list(${sqliteQuote(tableName)})`),
      ) as any[];
      for (const row of list) {
        if (typeof row.name !== "string" || row.origin === "pk") continue;
        const parts = (
          this.normalizeRows(
            await queryRunner.query(`PRAGMA index_info(${sqliteQuote(row.name)})`),
          ) as any[]
        ).sort((a, b) => Number(a.seqno) - Number(b.seqno));
        const columns = parts.some((part) => typeof part.name !== "string")
          ? null
          : parts.map((part) => String(part.name));
        if (row.origin === "u") {
          if (columns) uniqueConstraints.push(columns);
          continue;
        }
        const definition = definitionOf("index", row.name);
        if (definition) indexes.push({ name: row.name, definition, columns });
      }
      result.rebuildTables.push({
        tableName,
        entity,
        definition: definitionOf("table", tableName) ?? "",
        columns: dbColumns.map((col) => col.sqlite!),
        indexes,
        triggers: objects
          .filter((row) => row.type === "trigger" && typeof row.definition === "string")
          .map((row) => ({ name: String(row.name), definition: String(row.definition) })),
        foreignKeys: await this.getSqliteForeignKeys(queryRunner, tableName),
        uniqueConstraints,
      });
    }
    if (result.rebuildTables.length > 0) {
      result.rebuildViews = (
        this.normalizeRows(
          await queryRunner.query(
            "SELECT name, sql AS definition FROM sqlite_master WHERE type = 'view' ORDER BY rowid",
          ),
        ) as any[]
      )
        .filter((row) => typeof row.definition === "string")
        .map((row) => ({ name: String(row.name), definition: String(row.definition) }));
    }
  }

  /** Whether a migration may drop the index and create it again. */
  private droppable(index: DbIndex): boolean {
    return !index.constraint && index.columns !== null && index.definition !== null;
  }

  /**
   * An entity declares `def` under the name of `current`, but on other key
   * columns or with other uniqueness. Only an index on plain columns is
   * compared.
   */
  private indexRedefined(
    def: TableObjectDef,
    current: DbIndex,
    dialect: SchemaDialect,
  ): boolean {
    if (!def.columns || !this.droppable(current)) return false;
    const fold = (name: string) => (dialect === "postgres" ? name : name.toLowerCase());
    const columns = current.columns!;
    return (
      current.special ||
      current.unique !== (def.unique === true) ||
      columns.length !== def.columns.length ||
      columns.some((column, i) => fold(column) !== fold(def.columns![i]))
    );
  }

  /**
   * The index's name is one the naming strategy gives an index on its
   * columns: single, composite, unique or full-text. That marks an index
   * the ORM created; an index named any other way was made by hand.
   */
  private namedByStrategy(
    index: DbIndex,
    tableName: string,
    naming: NamingStrategy,
    dialect: SchemaDialect,
  ): boolean {
    const columns = index.columns!;
    const names = [
      naming.compositeIndexName(tableName, columns),
      naming.uniqueIndexName(tableName, columns),
      `fts_${tableName}_${columns.join("_")}`,
      ...(columns.length === 1 ? [naming.indexName(tableName, columns[0])] : []),
    ];
    const key = catalogName(index.name, dialect);
    return names.some(
      (name) => catalogName(fitGeneratedIndexName(name, dialect), dialect) === key,
    );
  }

  /**
   * The column drops of a diff, each with the indexes that would keep it from
   * going (`blockingIndexes`), in an order that works: a column a constraint
   * uses comes last. The server refuses to drop that one, and the indexes it
   * shares with other columns have to go with those.
   *
   * @internal
   */
  async planColumnDrops(
    diff: Pick<SchemaDiffResult, "dropColumns" | "renamedColumns" | "dropIndexes">,
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
  ): Promise<ColumnChange[]> {
    if (dialect === "postgres") return diff.dropColumns;
    const planned: ColumnChange[] = [];
    for (const table of new Set(diff.dropColumns.map((change) => change.tableName))) {
      // Columns are renamed, and indexes dropped, before any column is dropped.
      const renamed = new Map(
        (diff.renamedColumns ?? [])
          .filter((rename) => rename.tableName === table)
          .map((rename) => [rename.oldColumnName.toLowerCase(), rename.newColumnName]),
      );
      const now = (column: string) => renamed.get(column.toLowerCase()) ?? column;
      const gone = new Set(
        (diff.dropIndexes ?? [])
          .filter((index) => index.tableName === table)
          .map((index) => index.indexName),
      );
      const indexes = (await this.getDbIndexes(queryRunner, table, dialect))
        .filter((index) => !gone.has(index.name))
        .map((index) => ({ ...index, columns: index.columns?.map(now) ?? null }));
      const foreignKeys: Array<{ name?: string; columns?: string[] }> =
        dialect === "mysql"
          ? await this.getDbForeignKeys(queryRunner, table, dialect)
          : await this.getSqliteForeignKeys(queryRunner, table);
      const held = new Set(
        [
          ...foreignKeys.flatMap((fk) => (fk.columns ?? []).map(now)),
          ...indexes.flatMap((index) => (index.constraint ? (index.columns ?? []) : [])),
        ].map((column) => column.toLowerCase()),
      );
      const isHeld = (change: ColumnChange) => held.has(change.columnName.toLowerCase());
      const drops = diff.dropColumns.filter((change) => change.tableName === table);
      const ordered = [...drops.filter((c) => !isHeld(c)), ...drops.filter(isHeld)];
      const blocking = indexesBlockingDrops(
        ordered.map((change) => change.columnName),
        indexes,
        foreignKeys.map((fk) => ({ name: fk.name ?? "", columns: (fk.columns ?? []).map(now) })),
        dialect,
      );
      ordered.forEach(({ blockingIndexes: _, ...change }, i) =>
        planned.push(
          blocking[i].length > 0 ? { ...change, blockingIndexes: blocking[i] } : change,
        ),
      );
    }
    return planned;
  }

  /** The indexes on a table, the primary key's included. */
  private async getDbIndexes(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<DbIndex[]> {
    if (dialect === "sqlite") return this.getSqliteIndexes(queryRunner, tableName);
    if (dialect === "mysql") return this.getMySqlIndexes(queryRunner, tableName);

    // indnkeyatts (PostgreSQL 11+) counts the key columns before INCLUDE
    // ones; read through to_jsonb so an older server gets null, not an error.
    const rows = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT i.relname AS name, x.indisunique AS is_unique, (x.indisprimary OR EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid)) AS is_constraint, (x.indexprs IS NOT NULL) AS is_expression, pg_get_indexdef(x.indexrelid) AS definition, (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum WHERE k.ord <= COALESCE((to_jsonb(x) ->> 'indnkeyatts')::int, x.indnatts)) AS columns FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = ${schema ?? "public"} AND t.relname = ${tableName}`,
      ),
    ) as any[];
    return rows.map((row) => {
      const columns =
        typeof row.columns === "string" ? JSON.parse(row.columns) : row.columns;
      return {
        name: row.name,
        unique: row.is_unique === true,
        constraint: row.is_constraint === true,
        columns: row.is_expression === true || !Array.isArray(columns) ? null : columns,
        special: false,
        definition: typeof row.definition === "string" ? row.definition : null,
      };
    });
  }

  /**
   * MySQL / MariaDB indexes from `information_schema`, with the statement
   * that creates each one rebuilt from its key parts. MariaDB has no
   * functional key parts; on MySQL 8 one has no column name, and such an
   * index is not rebuilt.
   */
  private async getMySqlIndexes(
    queryRunner: QueryRunner,
    tableName: string,
  ): Promise<DbIndex[]> {
    const rows = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT s.INDEX_NAME AS name, s.NON_UNIQUE AS non_unique, s.INDEX_TYPE AS index_type, s.COLUMN_NAME AS column_name, s.SUB_PART AS sub_part, s.COLLATION AS sort_order, (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS c WHERE c.TABLE_SCHEMA = s.TABLE_SCHEMA AND c.TABLE_NAME = s.TABLE_NAME AND c.CONSTRAINT_NAME = s.INDEX_NAME AND c.CONSTRAINT_TYPE = 'FOREIGN KEY') AS foreign_keys FROM information_schema.STATISTICS s WHERE s.TABLE_SCHEMA = DATABASE() AND s.TABLE_NAME = ${tableName} ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX`,
      ),
    ) as any[];
    const wrap = (name: string) => `\`${name.replace(/`/g, "``")}\``;
    const byName = new Map<string, any[]>();
    for (const row of rows) {
      const name = row.name ?? row.NAME;
      if (typeof name !== "string") continue;
      byName.set(name, [...(byName.get(name) ?? []), row]);
    }
    return [...byName].map(([name, parts]) => {
      const type = String(parts[0].index_type ?? "BTREE").toUpperCase();
      const unique = Number(parts[0].non_unique) === 0;
      const special = type === "FULLTEXT" || type === "SPATIAL";
      const constraint = name === "PRIMARY" || Number(parts[0].foreign_keys) > 0;
      if (parts.some((part) => typeof part.column_name !== "string")) {
        return { name, unique, constraint, columns: null, special, definition: null };
      }
      const keys = parts.map(
        (part) =>
          `${wrap(part.column_name)}${part.sub_part != null ? `(${Number(part.sub_part)})` : ""}${part.sort_order === "D" ? " DESC" : ""}`,
      );
      const kind = special ? `${type} ` : unique ? "UNIQUE " : "";
      const using = type === "HASH" ? " USING HASH" : "";
      return {
        name,
        unique,
        constraint,
        columns: parts.map((part) => part.column_name),
        special,
        definition: `CREATE ${kind}INDEX ${wrap(name)} ON ${wrap(tableName)} (${keys.join(", ")})${using}`,
      };
    });
  }

  /**
   * SQLite indexes. One a UNIQUE or PRIMARY KEY clause made (origin other
   * than `c`) belongs to the table definition.
   */
  private async getSqliteIndexes(
    queryRunner: QueryRunner,
    tableName: string,
  ): Promise<DbIndex[]> {
    // PRAGMA takes no bound parameters: names go in as quoted identifiers.
    const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
    const list = this.normalizeRows(
      await queryRunner.query(`PRAGMA index_list(${quote(tableName)})`),
    ) as any[];
    const definitions = new Map<string, string>();
    for (const row of this.normalizeRows(
      await queryRunner.query(
        sql`SELECT name, sql AS definition FROM sqlite_master WHERE type = 'index' AND tbl_name = ${tableName}`,
      ),
    ) as any[]) {
      if (typeof row.definition === "string") definitions.set(row.name, row.definition);
    }
    const indexes: DbIndex[] = [];
    for (const row of list) {
      const name = row.name;
      if (typeof name !== "string") continue;
      const info = this.normalizeRows(
        await queryRunner.query(`PRAGMA index_info(${quote(name)})`),
      ) as any[];
      const parts = [...info].sort((a, b) => Number(a.seqno) - Number(b.seqno));
      indexes.push({
        name,
        unique: Number(row.unique) === 1,
        constraint: row.origin !== "c",
        columns: parts.some((part) => typeof part.name !== "string")
          ? null
          : parts.map((part) => part.name),
        special: false,
        definition: definitions.get(name) ?? null,
      });
    }
    return indexes;
  }

  /**
   * The foreign key constraints on a table (not SQLite), with their actions and their
   * definition as `FOREIGN KEY (…) REFERENCES … ON DELETE … ON UPDATE …`.
   * PostgreSQL prints the definition itself; on MySQL it is put together
   * from the catalog.
   */
  private async getDbForeignKeys(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<DbForeignKey[]> {
    if (dialect === "mysql") {
      const rows = this.normalizeRows(
        await queryRunner.query(
          sql`SELECT r.CONSTRAINT_NAME AS name, r.DELETE_RULE AS delete_rule, r.UPDATE_RULE AS update_rule, r.REFERENCED_TABLE_NAME AS referenced_table, CASE WHEN r.UNIQUE_CONSTRAINT_SCHEMA = DATABASE() THEN NULL ELSE r.UNIQUE_CONSTRAINT_SCHEMA END AS referenced_schema, GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ',') AS columns, GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ',') AS referenced_columns FROM information_schema.REFERENTIAL_CONSTRAINTS r JOIN information_schema.KEY_COLUMN_USAGE k ON k.CONSTRAINT_SCHEMA = r.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = r.CONSTRAINT_NAME AND k.TABLE_NAME = r.TABLE_NAME WHERE r.CONSTRAINT_SCHEMA = DATABASE() AND r.TABLE_NAME = ${tableName} GROUP BY r.CONSTRAINT_NAME, r.DELETE_RULE, r.UPDATE_RULE, r.REFERENCED_TABLE_NAME, r.UNIQUE_CONSTRAINT_SCHEMA`,
        ),
      ) as any[];
      const wrap = (name: string) => `\`${name.replace(/`/g, "``")}\``;
      const list = (names: unknown) =>
        String(names ?? "")
          .split(",")
          .map(wrap)
          .join(", ");
      return rows.map((row) => {
        const onDelete = mySqlAction(row.delete_rule);
        const onUpdate = mySqlAction(row.update_rule);
        // Qualified only when the referenced table is in another database.
        const referenced =
          (row.referenced_schema ? `${wrap(String(row.referenced_schema))}.` : "") +
          wrap(String(row.referenced_table));
        return {
          name: String(row.name),
          onDelete,
          onUpdate,
          columns: String(row.columns ?? "").split(","),
          ...(row.referenced_table && row.referenced_columns
            ? {
                referencedTable: String(row.referenced_table),
                referencedColumns: String(row.referenced_columns).split(","),
              }
            : {}),
          definition: `FOREIGN KEY (${list(row.columns)}) REFERENCES ${referenced} (${list(row.referenced_columns)}) ON DELETE ${onDelete} ON UPDATE ${onUpdate}`,
        };
      });
    }
    const rows = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT con.conname AS name, con.confdeltype AS delete_action, con.confupdtype AS update_action, pg_get_constraintdef(con.oid) AS definition, ref.relname AS referenced_table, ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(num, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.ord) AS columns, ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(num, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num ORDER BY k.ord) AS referenced_columns FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace JOIN pg_class ref ON ref.oid = con.confrelid WHERE con.contype = 'f' AND nsp.nspname = ${schema ?? "public"} AND rel.relname = ${tableName}`,
      ),
    ) as any[];
    return rows.map((row) => ({
      name: String(row.name),
      onDelete: PG_ACTIONS[String(row.delete_action)] ?? "NO ACTION",
      onUpdate: PG_ACTIONS[String(row.update_action)] ?? "NO ACTION",
      definition: String(row.definition),
      ...(Array.isArray(row.columns) && Array.isArray(row.referenced_columns)
        ? {
            columns: row.columns.map(String),
            referencedTable: String(row.referenced_table),
            referencedColumns: row.referenced_columns.map(String),
          }
        : {}),
    }));
  }

  /**
   * MySQL / MariaDB: every foreign key from or to a table of the database,
   * with the types of its columns. Columns have the names `renames` gives
   * them.
   */
  private async getJoinedForeignKeys(
    queryRunner: QueryRunner,
    renames: RenamedColumn[],
  ): Promise<JoinedForeignKey[]> {
    const rows = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT k.CONSTRAINT_NAME AS name, k.TABLE_NAME AS table_name, k.COLUMN_NAME AS column_name, k.REFERENCED_TABLE_NAME AS referenced_table, k.REFERENCED_COLUMN_NAME AS referenced_column, r.DELETE_RULE AS delete_rule, r.UPDATE_RULE AS update_rule, c.COLUMN_TYPE AS column_type, p.COLUMN_TYPE AS referenced_type FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME LEFT JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = DATABASE() AND k.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = k.TABLE_NAME AND c.COLUMN_NAME = k.COLUMN_NAME LEFT JOIN information_schema.COLUMNS p ON p.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_SCHEMA = DATABASE() AND p.TABLE_NAME = k.REFERENCED_TABLE_NAME AND p.COLUMN_NAME = k.REFERENCED_COLUMN_NAME WHERE k.REFERENCED_TABLE_NAME IS NOT NULL AND (k.TABLE_SCHEMA = DATABASE() OR k.REFERENCED_TABLE_SCHEMA = DATABASE()) ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      ),
    ) as any[];
    const now = (table: string, column: string) =>
      renames.find(
        (rename) =>
          rename.tableName.toLowerCase() === table.toLowerCase() &&
          rename.oldColumnName.toLowerCase() === column.toLowerCase(),
      )?.newColumnName ?? column;
    const byName = new Map<string, JoinedForeignKey>();
    for (const row of rows) {
      const tableName = String(row.table_name);
      const referencedTable = String(row.referenced_table);
      const key = `${tableName}\0${row.name}\0${referencedTable}`;
      const fk = byName.get(key) ?? {
        name: String(row.name),
        tableName,
        referencedTable,
        onDelete: mySqlAction(row.delete_rule),
        onUpdate: mySqlAction(row.update_rule),
        pairs: [],
      };
      byName.set(key, fk);
      fk.pairs.push({
        column: now(tableName, String(row.column_name)),
        type: row.column_type == null ? null : String(row.column_type),
        referencedColumn: now(referencedTable, String(row.referenced_column)),
        referencedType: row.referenced_type == null ? null : String(row.referenced_type),
      });
    }
    return [...byName.values()];
  }

  /**
   * The join tables that the entities' owning `@ManyToMany` sides declare, each
   * with its two columns, which have the types of the keys they reference. A
   * table lives in the schema of its owner.
   */
  private declaredJoinTables(
    entities: ClazzType<any>[],
    dialect: SchemaDialect,
  ): Array<JoinTableChange & { pin: { schema?: string }; columns: EntityColumnDef[] }> {
    const tables = new Map<
      string,
      JoinTableChange & { pin: { schema?: string }; columns: EntityColumnDef[] }
    >();
    for (const entity of entities) {
      const relations = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];
      for (const rel of relations) {
        if (!rel.joinTable?.name || tables.has(rel.joinTable.name)) continue;
        const { name: tableName, joinColumn, inverseJoinColumn } = rel.joinTable;
        const pinnedSchema = dialect === "postgres" ? getEntitySchema(entity) : undefined;
        tables.set(tableName, {
          tableName,
          ownerEntity: entity,
          pin: pinnedSchema ? { schema: pinnedSchema } : {},
          columns: [
            ...joinTableColumn(joinColumn, entity),
            ...joinTableColumn(inverseJoinColumn, rel.getRelatedEntity() as ClazzType<any>),
          ],
        });
      }
    }
    return [...tables.values()];
  }

  private getTableName<T>(entity: ClazzType<T>): string {
    const meta = Reflect.getMetadata(ENTITY_TOKEN, entity) as
      | EntityMetadata
      | undefined;
    return meta?.name ?? entity.name;
  }

  private getEntityColumns<T>(
    entity: ClazzType<T>,
    dialect?: SchemaDialect,
  ): Array<{ name: string; options: ColumnOption }> {
    return collectTableColumns(entity, dialect);
  }

  /**
   * `entities` by the table they are mapped to, in order. MySQL may take
   * `Users` and `users` for two tables, so only SQLite folds the case.
   */
  private entitiesByTable(
    entities: ClazzType<any>[],
    dialect: SchemaDialect,
    schema: string | undefined,
  ): ClazzType<any>[][] {
    const tables = new Map<string, ClazzType<any>[]>();
    for (const entity of entities) {
      const name = this.getTableName(entity);
      const key =
        dialect === "postgres"
          ? `${getEntitySchema(entity) ?? schema ?? "public"}\0${name}`
          : dialect === "sqlite"
            ? name.toLowerCase()
            : name;
      const mapped = tables.get(key);
      if (mapped) mapped.push(entity);
      else tables.set(key, [entity]);
    }
    return [...tables.values()];
  }

  private async getDbColumns(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<DbColumnInfo[]> {
    let rawResult: any;

    if (dialect === "sqlite") {
      // PRAGMA takes no bound parameters: the name goes in as a quoted
      // identifier, so any name the table could be created with is read
      // back — non-ASCII, hyphens and spaces included.
      const escaped = tableName.replace(/"/g, '""');
      // table_xinfo, not table_info: generated columns are hidden from
      // table_info, and the diff must see them to avoid re-adding an existing
      // generated column on every boot.
      rawResult = await queryRunner.query(`PRAGMA table_xinfo("${escaped}")`);
      const rows = this.normalizeRows(rawResult);
      return rows.map((row: any) => {
        const parsed = this.parseSqliteTypeLength(row.type || "TEXT");
        const defaultValue =
          typeof row.dflt_value === "string" ? row.dflt_value : null;
        return {
          column_name: row.name,
          data_type: parsed.type,
          is_nullable: row.notnull === 0 ? "YES" : "NO",
          character_maximum_length: parsed.length ?? null,
          numeric_precision: parsed.precision ?? null,
          numeric_scale: parsed.scale ?? null,
          column_default: defaultValue,
          sqlite: {
            name: String(row.name),
            type: String(row.type ?? ""),
            notNull: Number(row.notnull) === 1,
            defaultValue,
            primaryKey: Number(row.pk ?? 0),
            hidden: Number(row.hidden ?? 0),
          },
        };
      });
    }

    if (dialect === "mysql") {
      rawResult = await queryRunner.query(
        sql`SELECT COLUMN_NAME as column_name, DATA_TYPE as data_type, IS_NULLABLE as is_nullable, CHARACTER_MAXIMUM_LENGTH as character_maximum_length, NUMERIC_PRECISION as numeric_precision, NUMERIC_SCALE as numeric_scale, COLUMN_TYPE as column_type, COLUMN_DEFAULT as column_default, EXTRA as extra, COLLATION_NAME as collation_name, COLUMN_COMMENT as column_comment, COLUMN_KEY as column_key, (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName} AND CONSTRAINT_TYPE = 'PRIMARY KEY') as has_primary_key FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName}`,
      );
      return this.namedMariaDbJson(queryRunner, tableName, this.normalizeRows(rawResult));
    }

    const pgSchema = schema ?? "public";
    rawResult = await queryRunner.query(
      sql`SELECT column_name, data_type, is_nullable, character_maximum_length, numeric_precision, numeric_scale, column_default, udt_name, udt_schema, is_identity, EXISTS (SELECT 1 FROM pg_constraint p WHERE p.contype = 'p' AND p.conrelid = format('%I.%I', table_schema, table_name)::regclass AND ordinal_position = ANY(p.conkey)) AS in_primary_key, (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a WHERE a.attrelid = format('%I.%I', table_schema, table_name)::regclass AND a.attnum = ordinal_position) AS column_type FROM information_schema.columns WHERE table_schema = ${pgSchema} AND table_name = ${tableName}`,
    );
    return this.normalizeRows(rawResult);
  }

  private readonly mariaDb = new WeakMap<QueryRunner, Promise<boolean>>();

  /** Whether the MySQL-dialect server is MariaDB; asked once per connection. */
  private isMariaDb(queryRunner: QueryRunner): Promise<boolean> {
    let answer = this.mariaDb.get(queryRunner);
    if (!answer) {
      answer = (async () => {
        const rows = this.normalizeRows(
          await queryRunner.query("SELECT VERSION() AS version"),
        );
        return /mariadb/i.test(String((rows[0] as any)?.version ?? ""));
      })();
      this.mariaDb.set(queryRunner, answer);
    }
    return answer;
  }

  /** The collation a table gives its columns, or undefined when unknown. */
  private async mySqlTableCollation(
    queryRunner: QueryRunner,
    tableName: string,
  ): Promise<string | undefined> {
    const rows = this.normalizeRows(
      await queryRunner.query(
        sql`SELECT TABLE_COLLATION as table_collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName}`,
      ),
    );
    const collation = (rows[0] as any)?.table_collation;
    return typeof collation === "string" ? collation : undefined;
  }

  /**
   * Reports MariaDB's JSON columns the way MySQL does, as `json` without a
   * length. The catalog gives the `longtext` that MariaDB stores them as, so
   * a declared `json` never matched and was altered on every boot.
   */
  private async namedMariaDbJson(
    queryRunner: QueryRunner,
    tableName: string,
    columns: DbColumnInfo[],
  ): Promise<DbColumnInfo[]> {
    const isLongText = (col: DbColumnInfo) => col.data_type?.toLowerCase() === "longtext";
    if (!columns.some(isLongText) || !(await this.isMariaDb(queryRunner))) return columns;
    const json = await readMariaDbJsonColumns(
      (query) => queryRunner.query(query),
      tableName,
    );
    return columns.map((col) =>
      isLongText(col) && json.has(col.column_name)
        ? {
            ...col,
            data_type: "json",
            column_type: "json",
            character_maximum_length: null,
            collation_name: null,
          }
        : col,
    );
  }

  private async getDbTables(
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<string[]> {
    let rawResult: any;

    if (dialect === "sqlite") {
      // The tables a virtual table such as FTS5 keeps its data in go with it,
      // and SQLite refuses to drop them. Before 3.37 there is no table_list.
      const shadow = new Set(
        this.normalizeRows(await queryRunner.query("PRAGMA table_list"))
          .filter((row: any) => row.schema === "main" && row.type === "shadow")
          .map((row: any) => row.name),
      );
      rawResult = await queryRunner.query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      );
      return this.normalizeRows(rawResult)
        .map((row: any) => row.name)
        .filter((name: string) => !shadow.has(name));
    } else if (dialect === "mysql") {
      rawResult = await queryRunner.query(
        "SELECT TABLE_NAME as name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
      );
    } else {
      const pgSchema = schema ?? "public";
      rawResult = await queryRunner.query(
        sql`SELECT tablename as name FROM pg_tables WHERE schemaname = ${pgSchema}`,
      );
    }

    const rows = this.normalizeRows(rawResult);
    return rows.map((row: any) => row.name ?? row.TABLE_NAME ?? row.tablename);
  }

  /**
   * Parse SQLite type string to extract type and length.
   * e.g. "VARCHAR(255)" → { type: "VARCHAR", length: 255 },
   * "NUMERIC(10, 2)" → { type: "NUMERIC", precision: 10, scale: 2 }
   */
  private parseSqliteTypeLength(typeStr: string): {
    type: string;
    length?: number;
    precision?: number;
    scale?: number;
  } {
    const numeric = typeStr.match(/^(NUMERIC|DECIMAL)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)$/i);
    if (numeric) {
      return {
        type: numeric[1].toUpperCase(),
        precision: parseInt(numeric[2], 10),
        scale: numeric[3] !== undefined ? parseInt(numeric[3], 10) : 0,
      };
    }
    const match = typeStr.match(/^(\w+)\((\d+)\)$/);
    if (match) {
      return { type: match[1], length: parseInt(match[2], 10) };
    }
    return { type: typeStr };
  }

  /**
   * Resolves what type the entity declares for a column, in the two forms the
   * diff needs:
   *
   * - `ddl` — the driver's own rendering (`CHAR(36)`, `ENUM('a','b')`,
   *   `TEXT[]`, `"public"."post_status_enum"`). Emitted verbatim in ADD/ALTER
   *   COLUMN, so it matches the CREATE TABLE this server version would get.
   * - `compare` — the token INFORMATION_SCHEMA reports for that type, used to
   *   decide whether the column drifted.
   */
  private declareColumnType(
    option: ColumnOption | undefined,
    tableName: string,
    columnName: string,
    dialect: SchemaDialect,
    builder: ColumnDefinitionBuilder,
  ): {
    ddl: string;
    compare: string;
    length: number | null;
    namedType: boolean;
  } {
    const resolved: ColumnOption =
      option ?? ({ type: "varchar" } as ColumnOption);
    const ddl = builder.buildColumnTypeExpr(resolved, { tableName, columnName });
    const namedType =
      dialect === "postgres" &&
      (resolved.type === "array" || resolved.type === "enum");
    return {
      ddl,
      compare: comparisonToken(resolved, ddl, dialect),
      length: declaredLength(resolved, ddl),
      namedType,
    };
  }

  /**
   * Compare expected type (from entity metadata) with actual DB type.
   * Uses a simplified comparison since DB types can vary in detail.
   */
  private typesMatch(
    expected: string,
    actual: string,
    dialect: SchemaDialect,
  ): boolean {
    const e = expected.toUpperCase().trim();
    const a = actual.toUpperCase().trim();

    if (e === a) return true;

    // SQLite type affinity: broad matching since SQLite only has 5 storage classes
    if (dialect === "sqlite") {
      const sqliteAffinity: Record<string, string[]> = {
        TEXT: ["TEXT", "VARCHAR", "LONGTEXT", "CHAR", "UUID"],
        INTEGER: ["INTEGER", "INT", "TINYINT", "BIGINT", "BOOLEAN"],
        // Tables created before bigint columns were declared BIGINT hold
        // INTEGER; identical affinity, so it is not a type change.
        BIGINT: ["BIGINT", "INTEGER", "INT", "INT8"],
        REAL: ["REAL", "FLOAT", "DOUBLE"],
        NUMERIC: ["NUMERIC", "DECIMAL"],
        BLOB: ["BLOB", "BYTEA"],
      };
      const eAliases = sqliteAffinity[e];
      if (eAliases && eAliases.includes(a)) return true;
      return false;
    }

    // Handle common aliases for MySQL / PostgreSQL
    const aliases: Record<string, string[]> = {
      INT: ["INT", "INTEGER", "INT4"],
      VARCHAR: ["VARCHAR", "CHARACTER VARYING"],
      "CHARACTER VARYING": ["VARCHAR", "CHARACTER VARYING"],
      BOOLEAN: ["BOOLEAN", "BOOL"],
      TINYINT: ["TINYINT"],
      TEXT: ["TEXT", "LONGTEXT"],
      FLOAT: ["FLOAT", "REAL", "FLOAT4"],
      REAL: ["REAL", "FLOAT", "FLOAT4"],
      BIGINT: ["BIGINT", "INT8"],
      "TIMESTAMP WITHOUT TIME ZONE": [
        "TIMESTAMP WITHOUT TIME ZONE",
        "TIMESTAMP",
      ],
      TIMESTAMP: ["TIMESTAMP", "TIMESTAMP WITHOUT TIME ZONE"],
      "TIMESTAMP WITH TIME ZONE": ["TIMESTAMP WITH TIME ZONE", "TIMESTAMPTZ"],
      TIMESTAMPTZ: ["TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE"],
      DECIMAL: ["DECIMAL", "NUMERIC"],
      NUMERIC: ["NUMERIC", "DECIMAL"],
      BLOB: ["BLOB", "BYTEA"],
      BYTEA: ["BYTEA", "BLOB"],
      DATETIME: ["DATETIME", "TIMESTAMP"],
      JSON: ["JSON"],
      JSONB: ["JSONB"],
      CHARACTER: ["CHARACTER", "CHAR", "BPCHAR"],
      CHAR: ["CHAR", "CHARACTER", "BPCHAR"],
      UUID: ["UUID"],
    };

    const expectedAliases = aliases[e];
    if (expectedAliases && expectedAliases.includes(a)) return true;

    return false;
  }

  /**
   * Compare entity column length/precision with DB column metadata.
   * Returns true if they match (or if comparison is not applicable).
   */
  private lengthsMatch(
    expectedLength: number | null,
    entityOptions: ColumnOption | undefined,
    dbCol: DbColumnInfo,
  ): boolean {
    if (!entityOptions) return true;

    // Check character_maximum_length (varchar, char, etc.)
    if (
      expectedLength !== null &&
      expectedLength > 0 &&
      dbCol.character_maximum_length !== undefined &&
      dbCol.character_maximum_length !== null
    ) {
      if (expectedLength !== dbCol.character_maximum_length) {
        return false;
      }
    }

    // Check numeric precision
    if (
      entityOptions.precision !== undefined &&
      entityOptions.precision !== null &&
      dbCol.numeric_precision !== undefined &&
      dbCol.numeric_precision !== null
    ) {
      if (entityOptions.precision !== dbCol.numeric_precision) {
        return false;
      }
    }

    // Check numeric scale
    if (
      entityOptions.scale !== undefined &&
      entityOptions.scale !== null &&
      dbCol.numeric_scale !== undefined &&
      dbCol.numeric_scale !== null
    ) {
      if (entityOptions.scale !== dbCol.numeric_scale) {
        return false;
      }
    }

    return true;
  }

  /**
   * Detect ENUM type changes for PostgreSQL: compares the values each type has
   * with those that all of its columns declare. A type that does not exist is
   * marked as isNew.
   */
  private async detectEnumChanges(
    result: SchemaDiffResult,
    entities: ClazzType<any>[],
    namedTypes: Map<string, Map<string, string>>,
    queryRunner: QueryRunner,
    schema?: string,
  ): Promise<void> {
    const valuesOf = new Map<string, Promise<string[]>>();
    const currentValues = (enumName: string): Promise<string[]> => {
      let values = valuesOf.get(enumName);
      if (!values) {
        values = this.getPostgresEnumValues(queryRunner, enumName, schema);
        valuesOf.set(enumName, values);
      }
      return values;
    };

    // By type: the values that all of its columns declare.
    const declaredValues = new Map<string, string[]>();
    for (const entity of entities) {
      const tableName = this.getTableName(entity);

      for (const col of this.getEntityColumns(entity)) {
        if (col.options?.type !== "enum") continue;
        const enumValues = col.options.enumValues;
        if (!enumValues || enumValues.length === 0) continue;

        const colName = col.name ?? "unknown";
        let enumName = col.options.enumName ?? `${tableName}_${colName}_enum`;

        // The type the column has, under its old name if it is being renamed.
        const rename = result.renamedColumns?.find(
          (r) => r.tableName === tableName && r.newColumnName === colName,
        );
        const usedName = namedTypes.get(tableName)?.get(rename?.oldColumnName ?? colName);
        // No values: a type that is no enum, such as citext.
        if (usedName && (await currentValues(usedName)).length > 0) enumName = usedName;

        const others = declaredValues.get(enumName);
        declaredValues.set(
          enumName,
          others ? mergeEnumValues(others, enumValues) : [...enumValues],
        );
      }
    }

    for (const [enumName, values] of declaredValues) {
      const current = await currentValues(enumName);
      const change: EnumChange =
        current.length === 0
          ? { enumName, addValues: values, removeValues: [], isNew: true }
          : enumValueChange(enumName, values, current);
      if (change.addValues.length > 0 || change.removeValues.length > 0) {
        result.enumChanges!.push(change);
      }
    }
  }

  /**
   * Query PostgreSQL pg_enum + pg_type to get current enum values for a given type name.
   */
  private async getPostgresEnumValues(
    queryRunner: QueryRunner,
    enumName: string,
    schema?: string,
  ): Promise<string[]> {
    const pgSchema = schema ?? "public";
    const rawResult = await queryRunner.query(
      sql`SELECT e.enumlabel
          FROM pg_type t
          JOIN pg_enum e ON t.oid = e.enumtypid
          JOIN pg_namespace n ON t.typnamespace = n.oid
          WHERE t.typname = ${enumName}
            AND n.nspname = ${pgSchema}
          ORDER BY e.enumsortorder`,
    );
    const rows = this.normalizeRows(rawResult);
    return rows.map((row: any) => row.enumlabel);
  }

  /**
   * Turns 1:1 add/drop pairs into renames — but only when the entity says so
   * or the names leave no other reading.
   *
   * A rename and a column swap look identical from here (one drop, one add,
   * same type), and picking wrong carries the dropped column's rows into the
   * new column: `legacyNote` removed and `bio` added used to be renamed on the
   * spot, so every row's old note resurfaced as its bio. So a pair becomes a
   * rename when `@Column({ renamedFrom })` names the old column, or when the
   * two names read as the same column and neither has another suitor.
   * Everything else lands in `renameCandidates` and is applied as the declared
   * drop + add.
   */
  private detectRenames(
    result: SchemaDiffResult,
    dialect: SchemaDialect,
  ): void {
    const tables = new Set([
      ...result.addColumns.map((c) => c.tableName),
      ...result.dropColumns.map((c) => c.tableName),
    ]);

    for (const table of tables) {
      const adds = result.addColumns.filter((c) => c.tableName === table);
      const drops = result.dropColumns.filter((c) => c.tableName === table);

      const matchedAddIdx = new Set<number>();
      const matchedDropIdx = new Set<number>();

      const confirm = (
        ai: number,
        di: number,
        reason: "hint" | "similar-name",
      ): void => {
        const add = adds[ai];
        result.renamedColumns!.push({
          tableName: table,
          ...(add.schema ? { schema: add.schema } : {}),
          oldColumnName: drops[di].columnName,
          newColumnName: add.columnName,
          columnType: add.columnType ?? drops[di].currentType ?? "",
          reason,
        });
        matchedAddIdx.add(ai);
        matchedDropIdx.add(di);
      };

      // 1. Explicit hints first — they also take their drop out of the running
      //    for the inference pass below.
      for (let ai = 0; ai < adds.length; ai++) {
        const hint = adds[ai].renamedFrom;
        if (!hint) continue;
        const di = drops.findIndex(
          (d, i) =>
            !matchedDropIdx.has(i) &&
            d.columnName.toLowerCase() === hint.toLowerCase(),
        );
        // A hint naming a column that is not being dropped is inert: the
        // rename already happened, or the name was never in this table.
        if (di !== -1) confirm(ai, di, "hint");
      }

      // 2. Inference over what is left.
      const compatible = (ai: number, di: number): boolean =>
        this.renameTypesCompatible(adds[ai], drops[di], dialect);

      for (let ai = 0; ai < adds.length; ai++) {
        if (matchedAddIdx.has(ai)) continue;

        const fits: number[] = [];
        for (let di = 0; di < drops.length; di++) {
          if (matchedDropIdx.has(di)) continue;
          if (compatible(ai, di)) fits.push(di);
        }
        if (fits.length === 0) continue;

        const similar = fits.filter((di) =>
          columnNamesLookRenamed(adds[ai].columnName, drops[di].columnName),
        );

        if (similar.length === 1) {
          const di = similar[0];
          // The drop must have no other equally plausible new name, or the
          // pairing is a coin flip between two adds.
          const rivals = adds.filter(
            (a, other) =>
              other !== ai &&
              !matchedAddIdx.has(other) &&
              compatible(other, di) &&
              columnNamesLookRenamed(a.columnName, drops[di].columnName),
          );
          if (rivals.length === 0) {
            confirm(ai, di, "similar-name");
            continue;
          }
        }

        const ranked = (similar.length > 0 ? similar : fits)
          .slice()
          .sort(
            (l, r) =>
              columnNameSimilarity(adds[ai].columnName, drops[r].columnName) -
              columnNameSimilarity(adds[ai].columnName, drops[l].columnName),
          );
        result.renameCandidates!.push({
          tableName: table,
          ...(adds[ai].schema ? { schema: adds[ai].schema } : {}),
          newColumnName: adds[ai].columnName,
          candidateColumns: ranked.map((di) => drops[di].columnName),
          columnType: adds[ai].columnType ?? "",
          reason: similar.length > 1 ? "ambiguous" : "dissimilar-names",
        });
      }

      // Remove matched items from addColumns and dropColumns
      result.addColumns = result.addColumns.filter(
        (c) => c.tableName !== table || !matchedAddIdx.has(adds.indexOf(c)),
      );
      result.dropColumns = result.dropColumns.filter(
        (c) => c.tableName !== table || !matchedDropIdx.has(drops.indexOf(c)),
      );
    }
  }

  /**
   * Whether a dropped column could hold the added column's values unchanged:
   * same type, and the same length/precision where the entity declares one
   * and the database reports one. The database reports sizes no entity
   * declares — 32 for a PostgreSQL INTEGER, 65535 for a MySQL TEXT, the
   * longest label of a MySQL ENUM — and those say nothing about the pair.
   */
  private renameTypesCompatible(
    add: ColumnChange,
    drop: ColumnChange,
    dialect: SchemaDialect,
  ): boolean {
    const addType =
      add.comparisonType?.toUpperCase() ??
      stripTypeArguments(add.columnType ?? "");
    const dropType = (drop.currentType ?? "").toUpperCase();
    if (!this.typesMatch(addType, dropType, dialect)) return false;

    const agree = (declared?: number | null, actual?: number | null): boolean =>
      declared == null || actual == null || declared === actual;
    return (
      agree(add.expectedLength || null, drop.actualLength) &&
      agree(add.expectedPrecision, drop.actualPrecision) &&
      agree(add.expectedScale, drop.actualScale)
    );
  }

  private normalizeRows(result: any): DbColumnInfo[] {
    if (!result) return [];
    if (Array.isArray(result)) return result;
    if (result.results && Array.isArray(result.results)) return result.results;
    if (result.rows && Array.isArray(result.rows)) return result.rows;
    return [];
  }
}
