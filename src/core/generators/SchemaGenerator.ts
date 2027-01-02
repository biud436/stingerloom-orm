/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import { COLUMN_TOKEN, ColumnType } from "../../decorators/Column";
import {
  ENTITY_TOKEN,
  EntityMetadata,
  getEntitySchema,
} from "../../decorators/Entity";
import { AdvancedIndexOptions } from "../../decorators/Indexer";
import {
  ReferentialAction,
  referentialActionClause,
} from "../../types/ReferentialAction";
import {
  MANY_TO_MANY_TOKEN,
  ManyToManyMetadata,
} from "../../decorators/ManyToMany";
import { ColumnMetadata } from "../../scanner/ColumnScanner";
import { escapeSqlLiteral, sqlStringLiteral } from "../../utils/escapeSqlLiteral";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { NamingStrategy, DefaultNamingStrategy } from "./NamingStrategy";
import { RelationMetadataResolver } from "../RelationMetadataResolver";
import { buildKeyColumnMap } from "../PropertyColumnMap";
import {
  collectTableColumns,
  mergeComputedColumns,
  mergeTableColumns,
  EntityColumnDef,
} from "./entityColumns";
import { PrimaryKeyNotFoundError } from "../../errors/PrimaryKeyNotFoundError";
import {
  collectTableForeignKeys,
  collectTableRelations,
  generatorRelationResolver,
  TableForeignKey,
} from "./tableRelations";
import { oneToOneUniqueKeys } from "../oneToOneUniqueKeys";
import {
  tableCompositeIndexes,
  tableFullTextIndexes,
  tableJsonIndexes,
  tableSingleIndexes,
  tableUniqueIndexes,
} from "./tableIndexes";
import { fitGeneratedIndexName } from "./catalogName";
import {
  buildCreateTableDefinitions,
  buildInlineForeignKeyClause,
  foreignKeyColumnLists,
} from "../../dialects/createTableDefinitions";
import {
  ColumnDefinitionBuilder,
  createColumnDefinitionBuilder,
} from "../../dialects/ColumnDefinitionBuilder";
import type { CommonCapabilities } from "../../dialects/DialectCapabilities";
import type { DbVersion } from "../../dialects/DbVersion";

/**
 * Shared stateless strategy backing the deprecated static
 * {@link SchemaGenerator.generateForeignKeyName} forwarder, so the SHA1 FK
 * naming algorithm lives in exactly one place.
 */
const DEFAULT_NAMING_STRATEGY = new DefaultNamingStrategy();

export type SchemaDialect = "mysql" | "postgres" | "sqlite";

export interface SchemaGeneratorOptions {
  dialect: SchemaDialect;
  schema?: string; // PostgreSQL schema (default: "public")
  namingStrategy?: NamingStrategy;
  /** Feature capabilities of the connected database version. */
  capabilities?: CommonCapabilities;
  /** Database version (used for error messages). */
  version?: DbVersion;
  /**
   * The entities of each table that more than one is mapped to. Such a table
   * is written with what all of them declare.
   *
   * @internal
   */
  sharedTables?: ReadonlyArray<ReadonlyArray<ClazzType<any>>>;
}

type ColumnDef = EntityColumnDef;

/**
 * A named object a table carries besides its columns (an index or a foreign
 * key constraint), with the statement that creates it and the one that drops
 * it.
 */
export interface TableObjectDef {
  /** The index or constraint name. */
  name: string;
  /** The table it belongs to. */
  table: string;
  /**
   * The columns, in order: an index's key columns, a foreign key's column.
   * Absent for an index on an expression, a full-text or a JSON index.
   */
  columns?: string[];
  /** Set on a unique index. */
  unique?: true;
  /** A foreign key's referential actions, as its DDL writes them. */
  actions?: { onDelete: ReferentialAction; onUpdate: ReferentialAction };
  /** A foreign key's table as its DDL names it, quoted and qualified. */
  target?: string;
  ddl: string;
  drop: string;
}

type ForeignKeyDef = TableForeignKey & { constraintName: string };

/**
 * DDL generator. Reads entity metadata and produces CREATE TABLE / DROP TABLE DDL strings.
 * It only generates DDL strings without requiring a real DB connection, so it can be unit-tested.
 */
export class SchemaGenerator {
  private readonly dialect: SchemaDialect;
  private readonly pgSchema: string;
  private readonly namingStrategy: NamingStrategy;
  private readonly columnDefBuilder: ColumnDefinitionBuilder;
  private readonly capabilities?: CommonCapabilities;
  private readonly version?: DbVersion;
  private readonly sharedTables: ReadonlyArray<ReadonlyArray<ClazzType<any>>>;
  /** Lazily created FK shadow-property mapping source for index DDL resolution. */
  private relationResolver?: RelationMetadataResolver;

  constructor(options: SchemaGeneratorOptions) {
    this.dialect = options.dialect;
    this.pgSchema = options.schema ?? "public";
    this.namingStrategy = options.namingStrategy ?? new DefaultNamingStrategy();
    this.capabilities = options.capabilities;
    this.version = options.version;
    this.sharedTables = options.sharedTables ?? [];
    this.columnDefBuilder = createColumnDefinitionBuilder(
      this.dialect,
      this.pgSchema,
      options.capabilities,
    );
  }

  /**
   * Generates the CREATE TABLE DDL for a single entity.
   */
  generateCreateTableDDL<T>(entity: ClazzType<T>): string {
    const tableName = this.getTableName(entity);
    const columns = this.getColumns(entity);

    if (!columns.some((col) => col.options.primary)) {
      throw new PrimaryKeyNotFoundError(tableName);
    }

    // Built by the same helper as the drivers' createTable(), so this
    // migration-time DDL can never diverge from the runtime synchronize path.
    const columnDefs = buildCreateTableDefinitions(
      this.columnDefBuilder,
      tableName,
      columns,
      mergeComputedColumns(this.tableEntities(entity)),
    );

    // SQLite cannot ALTER TABLE ADD FOREIGN KEY: its constraints are part of
    // the CREATE TABLE statement, exactly as the driver's createTable() does.
    if (this.dialect === "sqlite") {
      for (const fk of this.getForeignKeys(entity)) {
        columnDefs.push(buildInlineForeignKeyClause((id) => this.wrapId(id), fk));
      }
    }

    const ddl = `CREATE TABLE IF NOT EXISTS ${this.wrapTable(tableName, this.schemaOf(entity))} (${columnDefs.join(", ")})`;

    if (this.dialect === "mysql") {
      return ddl + " ENGINE=InnoDB";
    }

    return ddl;
  }

  /**
   * SQLite: the CREATE TABLE statement that recreates an existing table as
   * `entity` declares it, under `tableName`. `extraColumns` (definitions of
   * columns the entity does not declare) follow the declared columns, and
   * `extraConstraints` (table constraints) follow the declared ones.
   */
  generateSqliteRebuildDDL<T>(
    entity: ClazzType<T>,
    tableName: string,
    extraColumns: string[],
    extraConstraints: string[],
  ): string {
    const ownName = this.getTableName(entity);
    const columns = this.getColumns(entity);
    if (!columns.some((col) => col.options.primary)) {
      throw new PrimaryKeyNotFoundError(ownName);
    }
    const definitions = buildCreateTableDefinitions(
      this.columnDefBuilder,
      ownName,
      columns,
      mergeComputedColumns(this.tableEntities(entity)),
    );
    // A composite key is a table constraint, the last definition.
    const compositeKey =
      columns.filter((col) => col.options.primary).length > 1 ? 1 : 0;
    definitions.splice(definitions.length - compositeKey, 0, ...extraColumns);
    for (const fk of this.getForeignKeys(entity)) {
      definitions.push(buildInlineForeignKeyClause((id) => this.wrapId(id), fk));
    }
    definitions.push(...extraConstraints);
    return `CREATE TABLE ${this.wrapId(tableName)} (${definitions.join(", ")})`;
  }

  /**
   * The foreign keys an entity's relations declare, on any dialect: their
   * column, the table and column they reference, and their actions.
   */
  declaredForeignKeys<T>(entity: ClazzType<T>): Array<{
    name: string;
    /** The key's columns, one unless it spans several. */
    columns: readonly string[];
    referencedTable: string;
    /** The referenced column at each position of `columns`. */
    referencedColumns: readonly string[];
    onDelete: ReferentialAction;
    onUpdate: ReferentialAction;
  }> {
    return this.getForeignKeys(entity).map((fk) => {
      const { columns, referenced } = foreignKeyColumnLists(fk);
      return {
        name: fk.constraintName,
        columns,
        referencedTable: fk.referencedTable,
        referencedColumns: referenced,
        onDelete: fk.onDelete ?? "NO ACTION",
        onUpdate: fk.onUpdate ?? "NO ACTION",
      };
    });
  }

  /**
   * The computed (generated) columns of an entity's table, by name: SQLite
   * computes them, so a rebuild does not copy them.
   */
  computedColumnNames<T>(entity: ClazzType<T>): string[] {
    return mergeComputedColumns(this.tableEntities(entity)).map((cc) => cc.name);
  }

  /** The names of an entity's table's columns, in order. */
  columnNames<T>(entity: ClazzType<T>): string[] {
    return this.getColumns(entity).map((col) => col.name);
  }

  /**
   * Generates the array of CREATE INDEX DDL statements for a single entity.
   * @Index() property decorator stores the TypeScript property key;
   * this method resolves it to the actual DB column name via @Column({ name }) (#176).
   */
  generateCreateIndexDDL<T>(entity: ClazzType<T>): string[] {
    return this.singleIndexDefs(entity).map((def) => def.ddl);
  }

  /** {@link generateCreateIndexDDL}, with each index's name and DROP. */
  private singleIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    const tableName = this.getTableName(entity);
    const schema = this.schemaOf(entity);
    const indexes = tableSingleIndexes(entity);
    const propColMap = this.buildPropertyToColumnMap(entity);
    return indexes.map((idx) => {
      // idx.name is the property key; resolve to actual DB column name
      const columnName = propColMap.get(idx.name) ?? idx.name;
      const indexName = this.fitName(
        this.namingStrategy.indexName(tableName, columnName),
      );
      const ifNotExists = this.dialect === "mysql" ? "" : "IF NOT EXISTS ";
      return this.indexDef(
        indexName,
        tableName,
        schema,
        `CREATE INDEX ${ifNotExists}${this.wrapId(indexName)} ON ${this.wrapTable(tableName, schema)} (${this.wrapId(columnName)})`,
        [columnName],
      );
    });
  }

  /**
   * Every index the entity declares on its table, by name: `@Index()`,
   * class-level `@Index([...])`, `@FullTextIndex`, `@JsonIndex`,
   * `@UniqueIndex` and the unique index of an owning `@OneToOne`, in the
   * order a new table creates them. A SINGLE_TABLE child's indexes are on its
   * root's table and come from the child.
   */
  generateIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    return [
      ...this.singleIndexDefs(entity),
      ...this.generateCompositeIndexDefs(entity),
      ...this.generateFullTextIndexDefs(entity),
      ...this.generateJsonIndexDefs(entity),
      ...this.uniqueIndexDefs(entity),
    ];
  }

  /** An index created by `ddl`, with the statement that drops it. */
  private indexDef(
    name: string,
    tableName: string,
    schema: string | undefined,
    ddl: string,
    columns?: string[],
    unique = false,
  ): TableObjectDef {
    let drop: string;
    if (this.dialect === "mysql") {
      drop = `DROP INDEX ${this.wrapId(name)} ON ${this.wrapTable(tableName, schema)}`;
    } else if (this.dialect === "postgres") {
      // A PostgreSQL index lives in its table's schema.
      drop = `DROP INDEX IF EXISTS ${this.wrapTable(name, schema)}`;
    } else {
      drop = `DROP INDEX IF EXISTS ${this.wrapId(name)}`;
    }
    return {
      name,
      table: tableName,
      ...(columns ? { columns } : {}),
      ...(unique ? { unique: true as const } : {}),
      ddl,
      drop,
    };
  }

  /**
   * Generates the array of ALTER TABLE ... ADD FOREIGN KEY DDL statements for a single entity.
   *
   * Empty on SQLite, which cannot add a constraint to an existing table —
   * {@link generateCreateTableDDL} declares the foreign keys inline there.
   */
  generateForeignKeyDDL<T>(entity: ClazzType<T>): string[] {
    return this.generateForeignKeyDefs(entity).map((def) => def.ddl);
  }

  /**
   * {@link generateForeignKeyDDL}, with each constraint's name and the
   * statement that drops it. Empty on SQLite.
   */
  generateForeignKeyDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    if (this.dialect === "sqlite") return [];
    const tableName = this.getTableName(entity);
    const schema = this.schemaOf(entity);
    const table = this.wrapTable(tableName, schema);
    return this.getForeignKeys(entity).map((fk) => {
      const { columns, referenced } = foreignKeyColumnLists(fk);
      const actions = {
        onDelete: fk.onDelete ?? "NO ACTION",
        onUpdate: fk.onUpdate ?? "NO ACTION",
      };
      const onDelete = referentialActionClause("ON DELETE", actions.onDelete);
      const onUpdate = referentialActionClause("ON UPDATE", actions.onUpdate);
      const name = this.wrapId(fk.constraintName);
      return {
        name: fk.constraintName,
        table: tableName,
        columns: [...columns],
        actions,
        target: table,
        ddl: `ALTER TABLE ${table} ADD CONSTRAINT ${name} FOREIGN KEY (${columns.map((c) => this.wrapId(c)).join(", ")}) REFERENCES ${this.wrapTable(fk.referencedTable, this.schemaOf(fk.referencedEntity))}(${referenced.map((c) => this.wrapId(c)).join(", ")})${onDelete}${onUpdate}`,
        drop:
          this.dialect === "mysql"
            ? `ALTER TABLE ${table} DROP FOREIGN KEY ${name}`
            : `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`,
      };
    });
  }

  /**
   * The foreign key constraints {@link generateForeignKeyDDL} adds to an
   * entity's table, by name — what a migration has to drop before the table.
   */
  foreignKeyNames<T>(entity: ClazzType<T>): string[] {
    return this.getForeignKeys(entity).map((fk) => fk.constraintName);
  }

  /**
   * Generates the array of CREATE UNIQUE INDEX DDL statements for a single entity.
   */
  generateUniqueIndexDDL<T>(entity: ClazzType<T>): string[] {
    return this.uniqueIndexDefs(entity).map((def) => def.ddl);
  }

  /** {@link generateUniqueIndexDDL}, with each index's name and DROP. */
  private uniqueIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    const tableName = this.getTableName(entity);
    const schema = this.schemaOf(entity);
    const propColMap = this.buildPropertyToColumnMap(entity);
    // Resolve property keys to actual DB column names (#176)
    const declared = tableUniqueIndexes(entity).map((uq) => ({
      columns: uq.columns.map((col) => propColMap.get(col) ?? col),
      name: uq.name,
    }));
    // The owning side of each @OneToOne whose join column is on this table.
    const primaryKey = this.getColumns(entity)
      .filter((col) => col.options?.primary)
      .map((col) => col.name);
    const oneToOnes = collectTableRelations(entity, generatorRelationResolver())
      .oneToOnes.map((r) => r.relation);
    const implicit = oneToOneUniqueKeys(oneToOnes, [
      primaryKey,
      ...declared.map((uq) => uq.columns),
    ]).map((columns) => ({ columns, name: undefined as string | undefined }));
    return [...declared, ...implicit].map((uq) => {
      const resolvedColumns = uq.columns;
      const indexName =
        uq.name ??
        this.fitName(this.namingStrategy.uniqueIndexName(tableName, resolvedColumns));
      const columnList = resolvedColumns
        .map((col) => this.wrapId(col))
        .join(", ");
      const ifNotExists = this.dialect === "mysql" ? "" : "IF NOT EXISTS ";
      return this.indexDef(
        indexName,
        tableName,
        schema,
        `CREATE UNIQUE INDEX ${ifNotExists}${this.wrapId(indexName)} ON ${this.wrapTable(tableName, schema)} (${columnList})`,
        resolvedColumns,
        true,
      );
    });
  }

  /**
   * Generates the array of CREATE INDEX DDL statements for a single entity (class-level composite indexes).
   * Supports advanced options: USING, WHERE, expression, INCLUDE.
   */
  generateCompositeIndexDDL<T>(entity: ClazzType<T>): string[] {
    return this.generateCompositeIndexDefs(entity).map((def) => def.ddl);
  }

  /**
   * Same DDL as {@link generateCompositeIndexDDL}, paired with the index name
   * each statement creates — the synchronize pass needs the name to decide
   * whether the index is already there.
   */
  generateCompositeIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    const tableName = this.getTableName(entity);
    const schema = this.schemaOf(entity);
    const compositeIndexes = tableCompositeIndexes(entity);
    const propColMap = this.buildPropertyToColumnMap(entity);
    return compositeIndexes.map((ci) => {
      const opts = ci.options;
      // Resolve property keys to DB column names, the way unique indexes
      // already do (#176). Under a naming strategy — or any explicit
      // `@Column({ name })` — `@Index(["createdAt"])` otherwise emitted
      // `("createdAt")` for a `created_at` column and the CREATE INDEX failed.
      // A name that is already a column name maps to itself.
      const resolvedColumns = ci.columns.map((col) => propColMap.get(col) ?? col);
      const indexName =
        ci.name ??
        opts?.name ??
        this.fitName(this.namingStrategy.compositeIndexName(tableName, resolvedColumns));

      return this.indexDef(
        indexName,
        tableName,
        schema,
        this.buildAdvancedIndexDDL(
          tableName,
          indexName,
          resolvedColumns,
          opts,
          schema,
        ),
        opts?.expression ? undefined : resolvedColumns,
      );
    });
  }

  /**
   * Builds a CREATE INDEX DDL with optional advanced features.
   * Unsupported features for a given dialect are silently skipped.
   */
  private buildAdvancedIndexDDL(
    tableName: string,
    indexName: string,
    columns: string[],
    opts?: AdvancedIndexOptions,
    schema?: string,
  ): string {
    const ifNotExists = (this.dialect === "postgres" || this.dialect === "sqlite")
      ? "IF NOT EXISTS " : "";

    // USING clause
    let usingClause = "";
    if (opts?.using) {
      const method = opts.using.toLowerCase();
      if (this.dialect === "mysql") {
        // MySQL only supports btree and hash
        if (method === "btree" || method === "hash") {
          usingClause = ` USING ${method.toUpperCase()}`;
        }
        // Other methods silently skipped for MySQL
      } else {
        // PostgreSQL/SQLite support all methods
        usingClause = ` USING ${method}`;
      }
    }

    // Column list or expression
    let columnExpr: string;
    if (opts?.expression) {
      columnExpr = `(${opts.expression})`;
    } else {
      columnExpr = `(${columns.map((col) => this.wrapId(col)).join(", ")})`;
    }

    // INCLUDE clause (PostgreSQL 11+ only)
    let includeClause = "";
    if (opts?.include && opts.include.length > 0 && this.dialect === "postgres") {
      const caps = this.capabilities as Record<string, boolean> | undefined;
      if (!caps || caps.supportsIndexInclude !== false) {
        const includeCols = opts.include.map((col) => this.wrapId(col)).join(", ");
        includeClause = ` INCLUDE (${includeCols})`;
      }
      // Silently skip INCLUDE for PG < 11
    }

    // WHERE clause (partial index — PostgreSQL and SQLite only)
    let whereClause = "";
    if (opts?.where && this.dialect !== "mysql") {
      whereClause = ` WHERE ${opts.where}`;
    }

    return `CREATE INDEX ${ifNotExists}${this.wrapId(indexName)} ON ${this.wrapTable(tableName, schema)}${usingClause} ${columnExpr}${includeClause}${whereClause}`;
  }

  /**
   * Generates the array of FULLTEXT / GIN index DDL statements for a single entity.
   *
   * - PostgreSQL: `CREATE INDEX ... USING gin (to_tsvector('lang', col1 || ' ' || col2))`
   * - MySQL: `CREATE FULLTEXT INDEX ... ON table (col1, col2)`
   * - SQLite: not supported (returns empty array).
   */
  generateFullTextIndexDDL<T>(entity: ClazzType<T>): string[] {
    return this.generateFullTextIndexDefs(entity).map((def) => def.ddl);
  }

  /** {@link generateFullTextIndexDDL}, with each index's name and DROP. */
  generateFullTextIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    if (this.dialect === "sqlite") return [];

    const tableName = this.getTableName(entity);
    const schema = this.schemaOf(entity);
    const ftIndexes = tableFullTextIndexes(entity);
    return ftIndexes.map((ft) => {
      const indexName =
        ft.name ?? this.fitName(`fts_${tableName}_${ft.columns.join("_")}`);

      if (this.dialect === "postgres") {
        // #285: validate + escape the text-search configuration name so it
        // can't break out of the SQL literal. Postgres `regconfig` values
        // are identifier-shaped (letters/digits/underscore), so reject
        // anything outside that grammar before applying defense-in-depth
        // escaping.
        const lang = sanitizeFullTextLanguage(ft.language ?? "english");
        const expr = ft.columns.length === 1
          ? `to_tsvector('${lang}', ${this.wrapId(ft.columns[0])})`
          : `to_tsvector('${lang}', ${ft.columns.map((c) => this.wrapId(c)).join(" || ' ' || ")})`;
        return this.indexDef(
          indexName,
          tableName,
          schema,
          `CREATE INDEX IF NOT EXISTS ${this.wrapId(indexName)} ON ${this.wrapTable(tableName, schema)} USING gin (${expr})`,
        );
      }

      // MySQL: FULLTEXT INDEX
      const columnList = ft.columns
        .map((c) => this.wrapId(c))
        .join(", ");
      return this.indexDef(
        indexName,
        tableName,
        schema,
        `CREATE FULLTEXT INDEX ${this.wrapId(indexName)} ON ${this.wrapTable(tableName, schema)} (${columnList})`,
      );
    });
  }

  /**
   * Emit CREATE INDEX DDL for `@JsonIndex()` declarations.
   *
   * - PostgreSQL: `CREATE INDEX ... USING gin ((col -> 'path') [opclass])`
   *   (or `USING gin (col [opclass])` when no path is supplied; `USING btree
   *   ((col ->> 'path'))` when `using: "btree"` is requested).
   * - MySQL/SQLite: returns an empty array. Functional JSON indexing on
   *   MySQL requires virtual generated columns which must be declared on
   *   the table itself, not inferred from an index-only decorator; SQLite
   *   has no GIN equivalent at all.
   */
  generateJsonIndexDDL<T>(entity: ClazzType<T>): string[] {
    return this.generateJsonIndexDefs(entity).map((def) => def.ddl);
  }

  /** {@link generateJsonIndexDDL}, with each index's name and DROP. */
  generateJsonIndexDefs<T>(entity: ClazzType<T>): TableObjectDef[] {
    if (this.dialect !== "postgres") {
      // Stay silent here. Users who adopt @JsonIndex for MySQL / SQLite
      // portability should be told once at startup (handled outside this
      // pure DDL-string generator), not per entity per sync.
      return [];
    }

    const tableName = this.getTableName(entity);
    const jsonIndexes = tableJsonIndexes(entity);
    if (jsonIndexes.length === 0) return [];

    const propertyToColumnMap = this.buildPropertyToColumnMap(entity);
    const jsonbColumns = new Set(
      this.getColumns(entity)
        .filter((col) => col.options?.type === "jsonb")
        .map((col) => col.name),
    );

    return jsonIndexes.map((ji) => {
      const columnName =
        propertyToColumnMap.get(ji.propertyKey) ?? ji.propertyKey;
      const wrappedCol = this.wrapId(columnName);

      const using = ji.options.using ?? "gin";
      const indexName =
        ji.options.name ??
        this.namingStrategy.jsonIndexName(tableName, columnName, ji.pathSegments, using);

      // Expression for the index column list
      let columnExpr: string;
      if (ji.pathSegments.length === 0) {
        // Whole-column index
        columnExpr = wrappedCol;
      } else if (using === "btree") {
        columnExpr = `(${this.pgTextExpression(wrappedCol, ji.pathSegments, jsonbColumns.has(columnName))})`;
      } else {
        // GIN on a jsonb subtree — chain `->` so the expression matches
        // `jsonb_ops` / `jsonb_path_ops` opclasses.
        columnExpr = `(${this.pgNavigateExpression(wrappedCol, ji.pathSegments)})`;
      }

      // Append opclass when meaningful (PG GIN on jsonb).
      const opclass =
        using === "gin" && ji.options.opclass ? ` ${ji.options.opclass}` : "";

      const whereClause = ji.options.where ? ` WHERE ${ji.options.where}` : "";

      return this.indexDef(
        indexName,
        tableName,
        this.schemaOf(entity),
        `CREATE INDEX IF NOT EXISTS ${this.wrapId(indexName)} ON ${this.wrapTable(tableName, this.schemaOf(entity))} USING ${using} (${columnExpr}${opclass})${whereClause}`,
      );
    });
  }

  /**
   * The text at a JSON path, written as `PostgresExpression.jsonExtract()`
   * writes it in a condition: the planner uses an expression index only for a
   * query that repeats the expression.
   */
  private pgTextExpression(
    wrappedColumn: string,
    path: ReadonlyArray<string | number>,
    jsonb: boolean,
  ): string {
    if (!jsonb && path.length > 1) {
      return `${wrappedColumn} #>> ${this.pgPathArrayLiteral(path)}`;
    }
    const parent = this.pgNavigateExpression(wrappedColumn, path.slice(0, -1));
    const leaf = path[path.length - 1];
    return `${parent} ->> ${typeof leaf === "number" ? leaf : sqlStringLiteral(leaf, "postgres")}`;
  }

  /**
   * Build a PG text[] path literal (`'{a,b,0,c}'::text[]`) suitable for the
   * `#>>` operator. Segments are escaped for the PG array syntax. Numeric
   * segments are emitted bare (PG coerces during `#>>`).
   */
  private pgPathArrayLiteral(
    path: ReadonlyArray<string | number>,
  ): string {
    const escaped = path.map((s) => {
      if (typeof s === "number") return String(s);
      // Quote segments containing special characters for PG array syntax;
      // escape embedded quotes and backslashes.
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s)) return s;
      return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    });
    return `'{${escaped.join(",")}}'::text[]`;
  }

  /**
   * Build a chained `-> ` / `-> N` navigation expression
   * (`"col" -> 'a' -> 0 -> 'b'`). Used inside the GIN index expression.
   */
  private pgNavigateExpression(
    wrappedColumn: string,
    path: ReadonlyArray<string | number>,
  ): string {
    let acc = wrappedColumn;
    for (const seg of path) {
      if (typeof seg === "number") {
        acc = `${acc} -> ${seg}`;
      } else {
        const literal = sqlStringLiteral(seg, "postgres");
        acc = `${acc} -> ${literal}`;
      }
    }
    return acc;
  }

  /**
   * Generates a DROP TABLE DDL.
   */
  generateDropTableDDL<T>(entity: ClazzType<T>): string {
    const tableName = this.getTableName(entity);
    return `DROP TABLE IF EXISTS ${this.wrapTable(tableName, this.schemaOf(entity))}`;
  }

  /**
   * Generates CREATE TABLE DDL for ManyToMany join tables.
   * Only processes the owning side (the side that declares joinTable); duplicate table names are skipped.
   * `only` narrows the result to the join tables it names.
   * Join column types are derived from the actual PK types of the referenced entities (#178).
   */
  generateManyToManyJoinTableDDL(
    entities: ClazzType<any>[],
    only?: ReadonlySet<string>,
  ): string[] {
    const ddls: string[] = [];
    const processedTables = new Set<string>();

    for (const entity of entities) {
      const m2mMeta = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];

      for (const rel of m2mMeta) {
        if (!rel.joinTable) continue;

        const { name, joinColumn, inverseJoinColumn } = rel.joinTable;
        if (only && !only.has(name)) continue;
        if (processedTables.has(name)) continue;
        processedTables.add(name);

        // The join table follows the owning side's schema.
        const wrappedTable = this.wrapTable(name, this.schemaOf(entity));
        const wrappedJoinCol = this.wrapId(joinColumn);
        const wrappedInverseCol = this.wrapId(inverseJoinColumn);

        // Derive join column types from the actual PK types (#178)
        const ownerPkType = this.findPrimaryKeyColumnType(entity);
        const relatedEntity = rel.getRelatedEntity() as ClazzType<any>;
        const relatedPkType = this.findPrimaryKeyColumnType(relatedEntity);

        const columnDefs = [
          `${wrappedJoinCol} ${ownerPkType} NOT NULL`,
          `${wrappedInverseCol} ${relatedPkType} NOT NULL`,
          `PRIMARY KEY (${wrappedJoinCol}, ${wrappedInverseCol})`,
        ];

        // SQLite cannot add the join table's foreign keys afterwards.
        if (this.dialect === "sqlite") {
          const ownerTable = this.getTableName(entity);
          const relatedTable = this.getTableName(relatedEntity);
          const ownerPk = this.findPrimaryKeyColumn(entity);
          const relatedPk = this.findPrimaryKeyColumn(relatedEntity);
          if (ownerPk) {
            columnDefs.push(
              `CONSTRAINT ${this.wrapId(this.namingStrategy.foreignKeyName(name, joinColumn, ownerTable))} FOREIGN KEY (${wrappedJoinCol}) REFERENCES ${this.wrapTable(ownerTable)}(${this.wrapId(ownerPk)}) ON DELETE CASCADE ON UPDATE CASCADE`,
            );
          }
          if (relatedPk) {
            columnDefs.push(
              `CONSTRAINT ${this.wrapId(this.namingStrategy.foreignKeyName(name, inverseJoinColumn, relatedTable))} FOREIGN KEY (${wrappedInverseCol}) REFERENCES ${this.wrapTable(relatedTable)}(${this.wrapId(relatedPk)}) ON DELETE CASCADE ON UPDATE CASCADE`,
            );
          }
        }

        let ddl = `CREATE TABLE IF NOT EXISTS ${wrappedTable} (${columnDefs.join(", ")})`;
        if (this.dialect === "mysql") {
          ddl += " ENGINE=InnoDB";
        }
        ddls.push(ddl);
      }
    }

    return ddls;
  }

  /**
   * Generates FOREIGN KEY DDL for ManyToMany join tables.
   */
  generateManyToManyForeignKeyDDL(
    entities: ClazzType<any>[],
    only?: ReadonlySet<string>,
  ): string[] {
    const ddls: string[] = [];
    const processedTables = new Set<string>();
    // Declared inline by generateManyToManyJoinTableDDL() on SQLite.
    if (this.dialect === "sqlite") return ddls;

    for (const entity of entities) {
      const m2mMeta = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];

      for (const rel of m2mMeta) {
        if (!rel.joinTable) continue;

        const { name, joinColumn, inverseJoinColumn } = rel.joinTable;
        if (only && !only.has(name)) continue;
        if (processedTables.has(name)) continue;
        processedTables.add(name);

        const ownerTable = this.getTableName(entity);
        const ownerSchema = this.schemaOf(entity);
        const relatedEntity = rel.getRelatedEntity() as ClazzType<any>;
        const relatedTable = this.getTableName(relatedEntity);
        const relatedSchema = this.schemaOf(relatedEntity);

        const ownerPk = this.findPrimaryKeyColumn(entity);
        const relatedPk = this.findPrimaryKeyColumn(relatedEntity);

        if (ownerPk) {
          const fkName = this.namingStrategy.foreignKeyName(name, joinColumn, ownerTable);
          ddls.push(
            `ALTER TABLE ${this.wrapTable(name, ownerSchema)} ADD CONSTRAINT ${fkName} FOREIGN KEY (${this.wrapId(joinColumn)}) REFERENCES ${this.wrapTable(ownerTable, ownerSchema)}(${this.wrapId(ownerPk)}) ON DELETE CASCADE ON UPDATE CASCADE`,
          );
        }

        if (relatedPk) {
          const fkName = this.namingStrategy.foreignKeyName(name, inverseJoinColumn, relatedTable);
          ddls.push(
            `ALTER TABLE ${this.wrapTable(name, ownerSchema)} ADD CONSTRAINT ${fkName} FOREIGN KEY (${this.wrapId(inverseJoinColumn)}) REFERENCES ${this.wrapTable(relatedTable, relatedSchema)}(${this.wrapId(relatedPk)}) ON DELETE CASCADE ON UPDATE CASCADE`,
          );
        }
      }
    }

    return ddls;
  }

  /**
   * Generates DROP TABLE DDL for ManyToMany join tables.
   */
  generateManyToManyDropDDL(
    entities: ClazzType<any>[],
    only?: ReadonlySet<string>,
  ): string[] {
    const ddls: string[] = [];
    const processedTables = new Set<string>();

    for (const entity of entities) {
      const m2mMeta = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];

      for (const rel of m2mMeta) {
        if (!rel.joinTable) continue;

        const { name } = rel.joinTable;
        if (only && !only.has(name)) continue;
        if (processedTables.has(name)) continue;
        processedTables.add(name);

        ddls.push(`DROP TABLE IF EXISTS ${this.wrapTable(name, this.schemaOf(entity))}`);
      }
    }

    return ddls;
  }

  /**
   * Generates CREATE TABLE + INDEX + FK DDL for multiple entities.
   */
  generateSchemaDDL(entities: ClazzType<any>[]): string[] {
    const ddls: string[] = [];

    // 1. CREATE TABLE (in order)
    for (const entity of entities) {
      ddls.push(this.generateCreateTableDDL(entity));
    }

    // 2. CREATE INDEX (single-column)
    for (const entity of entities) {
      ddls.push(...this.generateCreateIndexDDL(entity));
    }

    // 2b. CREATE INDEX (composite)
    for (const entity of entities) {
      ddls.push(...this.generateCompositeIndexDDL(entity));
    }

    // 2c. CREATE FULLTEXT/GIN INDEX
    for (const entity of entities) {
      ddls.push(...this.generateFullTextIndexDDL(entity));
    }

    // 2d. CREATE JSON-PATH INDEX (PG only; no-op elsewhere)
    for (const entity of entities) {
      ddls.push(...this.generateJsonIndexDDL(entity));
    }

    // 3. CREATE UNIQUE INDEX
    for (const entity of entities) {
      ddls.push(...this.generateUniqueIndexDDL(entity));
    }

    // 4. ADD FOREIGN KEY (after tables are created)
    for (const entity of entities) {
      ddls.push(...this.generateForeignKeyDDL(entity));
    }

    // 5. ManyToMany join tables
    ddls.push(...this.generateManyToManyJoinTableDDL(entities));

    // 6. ManyToMany join table FKs
    ddls.push(...this.generateManyToManyForeignKeyDDL(entities));

    return ddls;
  }

  /**
   * Generates DROP TABLE DDL for multiple entities in reverse order (due to FK dependencies).
   */
  generateDropSchemaDDL(entities: ClazzType<any>[]): string[] {
    const ddls: string[] = [];

    // Drop join tables first (FK dependencies)
    ddls.push(...this.generateManyToManyDropDDL(entities));

    // Drop entity tables in reverse order
    ddls.push(...[...entities].reverse().map((e) => this.generateDropTableDDL(e)));

    return ddls;
  }

  // ─────────────────────────────────────────────────────
  // Private helpers
  // ─────────────────────────────────────────────────────

  private getTableName<T>(entity: ClazzType<T>): string {
    const meta = Reflect.getMetadata(ENTITY_TOKEN, entity) as
      | EntityMetadata
      | undefined;
    return meta?.name ?? entity.name;
  }

  /**
   * The entities mapped to `entity`'s table, itself included.
   *
   * @internal
   */
  tableEntities(entity: ClazzType<any>): ReadonlyArray<ClazzType<any>> {
    return this.sharedTables.find((entities) => entities.includes(entity)) ?? [entity];
  }

  private getColumns<T>(entity: ClazzType<T>): ColumnDef[] {
    return mergeTableColumns(this.tableEntities(entity), this.dialect);
  }

  /**
   * Builds a map from TypeScript property keys to actual DB column names.
   * Used to resolve @Index() / @UniqueIndex() / @JsonIndex() property names
   * to the correct column (#176).
   *
   * Delegates to the shared {@link buildSharedPropertyToColumnMap} helper so
   * `@RelationColumn` FK shadow properties (e.g. `workspaceId` backing a
   * `workspace` relation with FK column `workspace_id`) resolve to the FK
   * column this generator actually emits in CREATE TABLE. Previously only
   * `@Column` metadata was consulted, so an `@Index()` on a shadow property
   * produced DDL against the nonexistent camelCase column — which
   * `continueOnError` then swallowed, silently dropping the index. A
   * `@ManyToOne` / owning `@OneToOne` property name resolves to its join
   * column the same way.
   */
  private buildPropertyToColumnMap<T>(entity: ClazzType<T>): Map<string, string> {
    const columns = (Reflect.getMetadata(COLUMN_TOKEN, entity.prototype) ??
      []) as ColumnMetadata[];
    this.relationResolver ??= new RelationMetadataResolver();
    return buildKeyColumnMap(
      { target: entity, columns },
      this.relationResolver,
    );
  }

  /**
   * The foreign keys of the entity's table, read the way synchronize reads
   * them: the join column from `@RelationColumn` or the `joinColumn` option,
   * the `references` target, and a JOINED child's key to its root.
   */
  private getForeignKeys<T>(entity: ClazzType<T>): ForeignKeyDef[] {
    const keys: ForeignKeyDef[] = [];
    for (const mapped of this.tableEntities(entity)) {
      const held = new Set(keys.map((fk) => fk.constraintName));
      keys.push(...this.ownForeignKeys(mapped).filter((fk) => !held.has(fk.constraintName)));
    }
    return keys;
  }

  /** The foreign keys that the relations of one entity declare. */
  private ownForeignKeys<T>(entity: ClazzType<T>): ForeignKeyDef[] {
    const { foreignKeys } = collectTableForeignKeys(
      entity,
      this.getTableName(entity),
      collectTableColumns(entity, this.dialect),
      {
        resolver: generatorRelationResolver(),
        namingStrategy: this.namingStrategy,
      },
    );
    return foreignKeys.map((fk) => ({
      ...fk,
      constraintName:
        fk.constraintName ??
        this.namingStrategy.foreignKeyName(
          this.getTableName(entity),
          fk.columnName,
          fk.referencedTable,
        ),
    }));
  }

  private findPrimaryKeyColumn<T>(entity: ClazzType<T>): string | null {
    const columns = this.getColumns(entity);
    const pk = columns.find((col) => col.options.primary);
    return pk?.name ?? null;
  }

  /**
   * Finds the first PK column's SQL type string for the given entity.
   * Used by ManyToMany join table DDL to derive the correct column type
   * instead of hard-coding INT (#178).
   */
  private findPrimaryKeyColumnType<T>(entity: ClazzType<T>): string {
    const columns = this.getColumns(entity);
    const pk = columns.find((col) => col.options.primary);
    if (!pk) return this.castType("int"); // fallback

    const colType = pk.options.type ?? "int";
    let sqlType = this.castType(colType);

    // Handle length for varchar/char types
    if (pk.options.length && pk.options.length > 0 && !sqlType.includes("(")
        && (colType === "varchar" || colType === "char")) {
      sqlType = `${sqlType}(${pk.options.length})`;
    }

    // Handle precision/scale (e.g., DECIMAL)
    if (sqlType.includes("$precision")) {
      sqlType = sqlType.replace("$precision", (pk.options.precision ?? 10).toString());
      sqlType = sqlType.replace("$scale", (pk.options.scale ?? 2).toString());
    }

    // Handle boolean MySQL placeholder
    if (colType === "boolean" && this.dialect === "mysql") {
      sqlType = sqlType.replace("$n", (pk.options.length ?? 1).toString());
    }

    return sqlType;
  }

  /**
   * Returns the names of all PK columns on the given entity.
   */
  findPrimaryKeyColumns<T>(entity: ClazzType<T>): string[] {
    const columns = this.getColumns(entity);
    return columns
      .filter((col) => col.options.primary)
      .map((col) => col.name);
  }

  private castType(type: ColumnType): string {
    return this.columnDefBuilder.castType(type);
  }

  private wrapId(name: string): string {
    return this.columnDefBuilder.wrapIdentifier(name);
  }

  /**
   * The schema an entity is pinned to via `@Entity({ schema })`, or
   * undefined when it follows the generator's default schema.
   */
  private schemaOf<T>(entity: ClazzType<T>): string | undefined {
    return getEntitySchema(entity);
  }

  /** A generated index name, fitted to the dialect's identifier limit. */
  private fitName(name: string): string {
    return fitGeneratedIndexName(name, this.dialect);
  }

  private wrapTable(name: string, schema?: string): string {
    if (this.dialect === "postgres") {
      const pgSchema = schema ?? this.pgSchema;
      return `"${pgSchema.replace(/"/g, '""')}"."${name.replace(/"/g, '""')}"`;
    }
    if (this.dialect === "sqlite") {
      return `"${name.replace(/"/g, '""')}"`;
    }
    return `\`${name.replace(/`/g, "``")}\``;
  }

  /**
   * Generates a hash-based FK constraint name.
   * Uses the first 8 characters of a SHA1 hash to guarantee uniqueness
   * while fitting within MySQL's 64-char and PostgreSQL's 63-char identifier limits.
   *
   * @deprecated Use `NamingStrategy.foreignKeyName()` instead. Removal target: 2.0.
   * This static method is kept for backward compatibility with existing driver
   * code and now forwards to {@link DefaultNamingStrategy.foreignKeyName} so a
   * single hash implementation backs both entry points.
   *
   * @param tableName - Source table name
   * @param column - FK column name
   * @param refTable - Referenced table name
   * @returns A unique FK name no longer than 63 characters
   */
  static generateForeignKeyName(tableName: string, column: string, refTable: string): string {
    return DEFAULT_NAMING_STRATEGY.foreignKeyName(tableName, column, refTable);
  }
}

// #285: PostgreSQL regconfig identifiers are letters/digits/underscore. Reject
// anything outside that grammar so a malicious `language` option cannot break
// out of the to_tsvector literal at startup. Defense-in-depth escape applied
// even on the validated path, since the value is interpolated into a literal.
const FULLTEXT_LANGUAGE_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function sanitizeFullTextLanguage(value: string): string {
  if (!FULLTEXT_LANGUAGE_PATTERN.test(value)) {
    throw new OrmError(
      OrmErrorCode.SCHEMA_ERROR,
      `Invalid @FullTextIndex language: "${value}". Expected a PostgreSQL ` +
        `text-search configuration identifier (letters, digits, underscore).`,
      "Use a valid regconfig name such as 'english', 'simple', 'korean'.",
    );
  }
  return escapeSqlLiteral(value);
}
