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
import {
  MANY_TO_MANY_TOKEN,
  ManyToManyMetadata,
} from "../../decorators/ManyToMany";
import { SchemaDialect, SchemaGenerator } from "./SchemaGenerator";
import { NamingStrategy } from "./NamingStrategy";
import { tableIndexEntities } from "./tableIndexes";
import {
  collectTableColumns,
  collectTableComputedColumns,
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
  currentType?: string;
  /**
   * MySQL / MariaDB: the column's whole current type as the server reports
   * it in `COLUMN_TYPE` (`varchar(20)`, `enum('a','b')`, `decimal(10,2)`),
   * where `currentType` holds only the type name. A `down` migration restores
   * the column to it. Set on alterColumns; undefined on other dialects and on
   * hand-built diffs.
   */
  currentColumnType?: string;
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
  enumName: string;
  addValues: string[];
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
   * Foreign key constraints to add to tables that already exist — reported
   * only under {@link SchemaDiffOptions.detectForeignKeys}.
   */
  addForeignKeys?: ForeignKeyChange[];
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
  /** MySQL / MariaDB only: the full type, `COLUMN_TYPE`. */
  column_type?: string | null;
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
   * its join tables in a pass of its own and leaves it off.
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
   * An index the database has but no entity declares is not reported.
   */
  detectIndexes?: boolean;

  /**
   * If true, report in `addForeignKeys` the foreign key constraints of the
   * entities' relations that a table which already exists lacks, matched by
   * name. Never reported on SQLite, which cannot add a constraint to an
   * existing table. `migrate:generate` turns it on; `synchronize` leaves it
   * off.
   */
  detectForeignKeys?: boolean;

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

interface QueryRunner {
  query: (sql: string | import("sql-template-tag").Sql) => Promise<any>;
}

/** PostgreSQL's identifier limit, in bytes (NAMEDATALEN - 1). */
const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

/**
 * An index or constraint name the way the database's catalog reports it, for
 * comparing a declared name with the ones a table has.
 *
 * - PostgreSQL cuts a longer name to 63 bytes (on a character boundary) when
 *   it creates the object, and keeps the case of a quoted name.
 * - MySQL / MariaDB and SQLite compare index and constraint names without
 *   regard to case.
 */
function catalogName(name: string, dialect: SchemaDialect): string {
  if (dialect !== "postgres") return name.toLowerCase();
  if (Buffer.byteLength(name, "utf8") <= POSTGRES_MAX_IDENTIFIER_BYTES) {
    return name;
  }
  let bytes = 0;
  let cut = "";
  for (const char of name) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > POSTGRES_MAX_IDENTIFIER_BYTES) break;
    cut += char;
  }
  return cut;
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

/** `CHAR(36)` → `CHAR`, `NUMERIC(10, 2)` → `NUMERIC`, `TEXT[]` → `TEXT`. */
function stripTypeArguments(type: string): string {
  const paren = type.indexOf("(");
  const base = paren === -1 ? type : type.slice(0, paren);
  return base.replace(/\[\s*\]\s*$/, "").trim().toUpperCase();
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
    const detectForeignKeys =
      options?.detectForeignKeys === true && dialect !== "sqlite";
    const tableObjects =
      options?.detectIndexes || detectForeignKeys
        ? {
            generator: new SchemaGenerator({
              dialect,
              namingStrategy: options?.namingStrategy,
            }),
            indexes: options?.detectIndexes === true,
            foreignKeys: detectForeignKeys,
          }
        : undefined;
    if (tableObjects?.indexes) result.addIndexes = [];
    if (tableObjects?.foreignKeys) result.addForeignKeys = [];

    for (const entity of entities) {
      const tableName = this.getTableName(entity);
      entityTableNames.add(tableName.toLowerCase());
      const entityColumns = this.getEntityColumns(entity);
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
        dbColumnMap.set(col.column_name.toLowerCase(), col);
      }

      const entityColumnNames = new Set<string>();

      for (const col of entityColumns) {
        const colName = col.name ?? "unknown";
        entityColumnNames.add(colName.toLowerCase());
        const dbCol = dbColumnMap.get(colName.toLowerCase());
        const declared = this.declareColumnType(
          col.options,
          tableName,
          colName,
          dialect,
          columnBuilder,
        );
        // Length/precision must not be appended after `[]` or after a named
        // enum type ("TEXT[](255)" / `"public"."x_enum"(255)` are both
        // invalid), so those columns report none.
        const expectedLength = declared.namedType ? null : declared.length;
        const expectedPrecision = declared.namedType
          ? null
          : (col.options?.precision ?? null);
        const expectedScale = declared.namedType
          ? null
          : (col.options?.scale ?? null);

        if (!dbCol) {
          // Column exists in entity but not in DB — needs to be added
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
        } else {
          // Column exists in both — check for type changes
          const expectedType = declared.compare;
          const actualType = dbCol.data_type.toUpperCase();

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

          const alter = (typeChanged: boolean): ColumnChange => ({
            tableName,
            ...pin,
            columnName: colName,
            columnType: declared.ddl,
            comparisonType: declared.compare,
            currentType: dbCol.data_type,
            ...(dbCol.column_type
              ? { currentColumnType: dbCol.column_type }
              : {}),
            ...(currentEnumValues ? { currentEnumValues } : {}),
            ...(col.options?.default !== undefined
              ? { defaultValue: col.options.default }
              : {}),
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

          if (!this.typesMatch(expectedType, actualType, dialect)) {
            result.alterColumns.push(alter(true));
          } else if (!this.lengthsMatch(expectedLength, col.options, dbCol)) {
            // Types match but length/precision differs
            result.alterColumns.push(alter(true));
          } else if (
            mySqlEnumValuesChanged(col.options?.enumValues, currentEnumValues)
          ) {
            // Both are ENUM, but the value list changed.
            result.alterColumns.push(alter(true));
          } else if (expectedNullable !== dbNullable && !col.options?.primary) {
            // Type and length match, but nullability drifted — emit a
            // nullability-only alter. Primary-key columns are skipped: their
            // nullability is structurally fixed and dialect-quirky (SQLite's
            // `INTEGER PRIMARY KEY` reports notnull=0 / is_nullable="YES").
            // `typeChanged: false` tells the generators to skip the TYPE rewrite
            // and emit only `SET/DROP NOT NULL` (Postgres) or restate the column
            // via `MODIFY COLUMN` (MySQL).
            result.alterColumns.push(alter(false));
          }
        }
      }

      // @ComputedColumn handling: a generated column that already exists is
      // recognized as entity-owned (so the drop scan below never flags it —
      // before this, synchronize: true DROPPED migration-created generated
      // columns on MySQL/PostgreSQL). A missing one becomes an
      // addComputedColumns entry; an existing one is never type-compared
      // (expression drift is left to hand-written migrations).
      for (const cc of this.getComputedColumns(entity)) {
        entityColumnNames.add(cc.name.toLowerCase());
        if (!dbColumnMap.has(cc.name.toLowerCase())) {
          result.addComputedColumns!.push({ tableName, ...pin, column: cc });
        }
      }

      // Check for columns in DB that are not in entity — candidates for drop
      for (const [dbColName, dbCol] of dbColumnMap) {
        if (!entityColumnNames.has(dbColName)) {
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
          entity,
          tableName,
          pinnedSchema,
          pinnedSchema ?? schema,
          tableObjects,
          queryRunner,
          dialect,
        );
      }
    }

    if (options?.detectJoinTables) {
      result.addJoinTables = await this.detectMissingJoinTables(
        declaredEntities,
        new Set(result.addTables),
        queryRunner,
        dialect,
        schema,
      );
    }

    // Detect ENUM changes (PostgreSQL only)
    if (dialect === "postgres") {
      await this.detectEnumChanges(result, entities, queryRunner, schema);
    }

    // Detect column renames: match 1:1 add/drop pairs with same type per table
    this.detectRenames(result, dialect);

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
   * catalog stores it (see {@link catalogName}).
   */
  private async detectMissingTableObjects(
    result: SchemaDiffResult,
    entity: ClazzType<any>,
    tableName: string,
    pinnedSchema: string | undefined,
    lookupSchema: string | undefined,
    tableObjects: {
      generator: SchemaGenerator;
      indexes: boolean;
      foreignKeys: boolean;
    },
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
  ): Promise<void> {
    const pin = pinnedSchema ? { schema: pinnedSchema } : {};

    if (tableObjects.indexes) {
      const existing = new Set(
        (await this.getDbIndexNames(queryRunner, tableName, dialect, lookupSchema))
          .map((name) => catalogName(name, dialect)),
      );
      for (const declaring of tableIndexEntities(entity)) {
        for (const def of tableObjects.generator.generateIndexDefs(declaring)) {
          const key = catalogName(def.name, dialect);
          if (existing.has(key)) continue;
          // A SINGLE_TABLE child sees the indexes its root declares too.
          existing.add(key);
          result.addIndexes!.push({
            tableName,
            ...pin,
            indexName: def.name,
            entity: declaring,
          });
        }
      }
    }

    if (tableObjects.foreignKeys) {
      const existing = new Set(
        (
          await this.getDbForeignKeyNames(
            queryRunner,
            tableName,
            dialect,
            lookupSchema,
          )
        ).map((name) => catalogName(name, dialect)),
      );
      for (const def of tableObjects.generator.generateForeignKeyDefs(entity)) {
        const key = catalogName(def.name, dialect);
        if (existing.has(key)) continue;
        existing.add(key);
        result.addForeignKeys!.push({
          tableName,
          ...pin,
          constraintName: def.name,
          entity,
        });
      }
    }
  }

  /** The names of the indexes on a table, the primary key's included. */
  private async getDbIndexNames(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<string[]> {
    let rawResult: any;
    if (dialect === "sqlite") {
      const escaped = tableName.replace(/"/g, '""');
      rawResult = await queryRunner.query(`PRAGMA index_list("${escaped}")`);
    } else if (dialect === "mysql") {
      rawResult = await queryRunner.query(
        sql`SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName}`,
      );
    } else {
      rawResult = await queryRunner.query(
        sql`SELECT indexname AS name FROM pg_indexes WHERE schemaname = ${schema ?? "public"} AND tablename = ${tableName}`,
      );
    }
    return this.normalizeRows(rawResult)
      .map((row: any) => row.name ?? row.NAME)
      .filter((name: unknown): name is string => typeof name === "string");
  }

  /** The names of the foreign key constraints on a table (not SQLite). */
  private async getDbForeignKeyNames(
    queryRunner: QueryRunner,
    tableName: string,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<string[]> {
    let rawResult: any;
    if (dialect === "mysql") {
      rawResult = await queryRunner.query(
        sql`SELECT CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName} AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
      );
    } else {
      rawResult = await queryRunner.query(
        sql`SELECT con.conname AS name FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace WHERE con.contype = 'f' AND nsp.nspname = ${schema ?? "public"} AND rel.relname = ${tableName}`,
      );
    }
    return this.normalizeRows(rawResult)
      .map((row: any) => row.name ?? row.NAME)
      .filter((name: unknown): name is string => typeof name === "string");
  }

  /**
   * The join tables the entities' owning `@ManyToMany` sides declare that the
   * database does not have. One whose owner's table is itself new is taken
   * as missing without a query.
   */
  private async detectMissingJoinTables(
    entities: ClazzType<any>[],
    newTables: ReadonlySet<string>,
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<JoinTableChange[]> {
    const missing: JoinTableChange[] = [];
    const seen = new Set<string>();
    for (const entity of entities) {
      const relations = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];
      for (const rel of relations) {
        const tableName = rel.joinTable?.name;
        if (!tableName || seen.has(tableName)) continue;
        seen.add(tableName);
        const ownerIsNew = newTables.has(
          this.getTableName(tableOwnerEntity(entity)),
        );
        if (!ownerIsNew) {
          // The join table lives in its owner's schema.
          const pinnedSchema =
            dialect === "postgres" ? getEntitySchema(entity) : undefined;
          const dbColumns = await this.getDbColumns(
            queryRunner,
            tableName,
            dialect,
            pinnedSchema ?? schema,
          );
          if (dbColumns.length > 0) continue;
        }
        missing.push({ tableName, ownerEntity: entity });
      }
    }
    return missing;
  }

  private getTableName<T>(entity: ClazzType<T>): string {
    const meta = Reflect.getMetadata(ENTITY_TOKEN, entity) as
      | EntityMetadata
      | undefined;
    return meta?.name ?? entity.name;
  }

  private getEntityColumns<T>(
    entity: ClazzType<T>,
  ): Array<{ name: string; options: ColumnOption }> {
    return collectTableColumns(entity);
  }

  private getComputedColumns<T>(
    entity: ClazzType<T>,
  ): ComputedColumnMetadata[] {
    return collectTableComputedColumns(entity);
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
        return {
          column_name: row.name,
          data_type: parsed.type,
          is_nullable: row.notnull === 0 ? "YES" : "NO",
          character_maximum_length: parsed.length ?? null,
          numeric_precision: parsed.precision ?? null,
          numeric_scale: parsed.scale ?? null,
        };
      });
    }

    if (dialect === "mysql") {
      rawResult = await queryRunner.query(
        sql`SELECT COLUMN_NAME as column_name, DATA_TYPE as data_type, IS_NULLABLE as is_nullable, CHARACTER_MAXIMUM_LENGTH as character_maximum_length, NUMERIC_PRECISION as numeric_precision, NUMERIC_SCALE as numeric_scale, COLUMN_TYPE as column_type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableName}`,
      );
    } else {
      const pgSchema = schema ?? "public";
      rawResult = await queryRunner.query(
        sql`SELECT column_name, data_type, is_nullable, character_maximum_length, numeric_precision, numeric_scale FROM information_schema.columns WHERE table_schema = ${pgSchema} AND table_name = ${tableName}`,
      );
    }

    return this.normalizeRows(rawResult);
  }

  private async getDbTables(
    queryRunner: QueryRunner,
    dialect: SchemaDialect,
    schema?: string,
  ): Promise<string[]> {
    let rawResult: any;

    if (dialect === "sqlite") {
      rawResult = await queryRunner.query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      );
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
   * Detect ENUM type changes for PostgreSQL.
   * For new tables, marks enums as isNew. For existing tables, queries pg_enum/pg_type
   * to compare current vs expected values.
   */
  private async detectEnumChanges(
    result: SchemaDiffResult,
    entities: ClazzType<any>[],
    queryRunner: QueryRunner,
    schema?: string,
  ): Promise<void> {
    const processedEnums = new Set<string>();

    for (const entity of entities) {
      const tableName = this.getTableName(entity);
      const entityColumns = this.getEntityColumns(entity);
      const isNewTable = result.addTables.includes(tableName);

      for (const col of entityColumns) {
        if (col.options?.type !== "enum") continue;
        const enumValues = col.options.enumValues;
        if (!enumValues || enumValues.length === 0) continue;

        const colName = col.name ?? "unknown";
        const enumName = col.options.enumName ?? `${tableName}_${colName}_enum`;

        if (processedEnums.has(enumName)) continue;
        processedEnums.add(enumName);

        if (isNewTable) {
          // New table — enum type needs to be created
          result.enumChanges!.push({
            enumName,
            addValues: [...enumValues],
            removeValues: [],
            isNew: true,
          });
        } else {
          // Existing table — query current enum values from pg_enum + pg_type
          const currentValues = await this.getPostgresEnumValues(
            queryRunner,
            enumName,
            schema,
          );

          if (currentValues.length === 0) {
            // Enum type does not exist yet (new column on existing table)
            result.enumChanges!.push({
              enumName,
              addValues: [...enumValues],
              removeValues: [],
              isNew: true,
            });
          } else {
            // Compare current vs expected
            const currentSet = new Set(currentValues);
            const expectedSet = new Set(enumValues);
            const addValues = enumValues.filter((v) => !currentSet.has(v));
            const removeValues = currentValues.filter(
              (v) => !expectedSet.has(v),
            );

            if (addValues.length > 0 || removeValues.length > 0) {
              result.enumChanges!.push({
                enumName,
                addValues,
                removeValues,
                isNew: false,
              });
            }
          }
        }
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
   * same type, and same length/precision when the DB reported any.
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

    // Only compare sizes when the DB reported any.
    const hasLengthInfo =
      drop.actualLength != null || drop.actualPrecision != null;
    if (!hasLengthInfo) return true;
    return (
      (add.expectedLength ?? null) === (drop.actualLength ?? null) &&
      (add.expectedPrecision ?? null) === (drop.actualPrecision ?? null) &&
      (add.expectedScale ?? null) === (drop.actualScale ?? null)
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
