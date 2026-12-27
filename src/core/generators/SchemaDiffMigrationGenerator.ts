/* eslint-disable @typescript-eslint/no-explicit-any */
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  SchemaDiffResult,
  ColumnChange,
  RenamedColumn,
  EnumChange,
  IndexDropChange,
  ColumnDefaultChange,
  ForeignKeyActionChange,
  ForeignKeyDropChange,
  TableRebuild,
  type SqliteForeignKey,
  sqliteForeignKeyClause,
  alterSequenceSql,
  withDeclaredSize,
} from "./SchemaDiff";
import { dropColumnSql } from "./columnDropIndexes";
import { valueAfter } from "./enumValueChange";
import {
  addLinkedForeignKeySql,
  columnChangeSteps,
  dropLinkedForeignKeySql,
} from "./linkedColumnChanges";
import { mySqlModifyDefinition } from "./mySqlModifyColumn";
import { postgresTypeActions } from "./postgresTypeChange";
import {
  SchemaGenerator,
  SchemaDialect,
  TableObjectDef,
} from "./SchemaGenerator";
import { createColumnDefinitionBuilder } from "../../dialects/ColumnDefinitionBuilder";
import {
  addColumnDefaultClause,
  renderDefaultValue,
} from "../../dialects/columnDefault";
import { getEntitySchema } from "../../decorators/Entity";
import { DefaultNamingStrategy, NamingStrategy } from "./NamingStrategy";
import { collectTableColumns, tableOwnerEntity } from "./entityColumns";
import { tableIndexEntities } from "./tableIndexes";
import {
  collectTableForeignKeys,
  generatorRelationResolver,
} from "./tableRelations";
import { ClazzType } from "../../utils";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import type { CommonCapabilities } from "../../dialects/DialectCapabilities";
import { UnsupportedFeatureError } from "../../errors/UnsupportedFeatureError";

const DEPENDENCY_NAMING = new DefaultNamingStrategy();

/**
 * Escapes an enum value for safe embedding in DDL strings.
 * Rejects null bytes and escapes backslashes and single quotes.
 */
function escapeEnumValue(val: string): string {
  if (val.includes("\0")) {
    throw new OrmError(
      OrmErrorCode.SCHEMA_ERROR,
      `Enum value contains null byte`,
    );
  }
  return val.replace(/\\/g, "\\\\").replace(/'/g, "''");
}

/**
 * Renders a value as a PostgreSQL escape-string literal (`E'...'`).
 *
 * escapeEnumValue doubles backslashes to keep the literal closed, which is
 * only correct under escape-string semantics. In a plain `'...'` literal with
 * the default `standard_conforming_strings = on`, a backslash is literal, so
 * the doubled backslash would be stored verbatim and corrupt any enum value
 * containing a `\`. The `E'...'` prefix forces escape-string semantics
 * regardless of the server setting. Postgres-only (MySQL inline `ENUM(...)`
 * keeps the plain `'...'` form).
 */
function pgEnumLiteral(val: string): string {
  return `E'${escapeEnumValue(val)}'`;
}

/** An index or foreign key constraint to add to a table that exists. */
interface ExistingTableObject {
  kind: "index" | "foreignKey";
  /** The entity the diff entry names. */
  entity: ClazzType<any>;
  def: TableObjectDef;
}

/**
 * Generates a Migration TypeScript file from a SchemaDiffResult.
 */
export class SchemaDiffMigrationGenerator {
  private readonly capabilities?: CommonCapabilities;
  private readonly versionString?: string;

  private readonly namingStrategy?: NamingStrategy;
  private readonly schema?: string;

  /**
   * @param namingStrategy Names the indexes and foreign keys of new tables.
   *   Pass the one the application runs with, so a migration creates them
   *   under the names `synchronize` looks for.
   */
  /**
   * @param schema PostgreSQL: the connection's `schema` option, the schema an
   *   unpinned table lives in. The statements SchemaGenerator renders (CREATE
   *   TABLE, indexes, foreign keys) are qualified with it; without it they
   *   name `public`.
   */
  constructor(
    capabilities?: CommonCapabilities,
    versionString?: string,
    namingStrategy?: NamingStrategy,
    schema?: string,
  ) {
    this.capabilities = capabilities;
    this.versionString = versionString;
    this.namingStrategy = namingStrategy;
    this.schema = schema;
  }

  /**
   * Generates the contents of a Migration TypeScript file from the diff result.
   */
  generate(diff: SchemaDiffResult, dialect: SchemaDialect): string {
    const timestamp = Date.now();
    const className = `AutoMigration_${timestamp}`;
    const upStatements = this.buildUpStatements(diff, dialect);
    const downStatements = this.buildDownStatements(diff, dialect);

    return [
      `import { Migration, MigrationContext } from "@stingerloom/orm";`,
      ``,
      `export class ${className} extends Migration {`,
      ...(this.splitRebuilds(diff, dialect).rebuilds.length > 0
        ? [
            `  // SQLite recreates a table with foreign keys off, and turns them off`,
            `  // only outside a transaction, so this migration opens its own.`,
            `  readonly transaction = false;`,
            ``,
          ]
        : []),
      `  async up({ query }: MigrationContext): Promise<void> {`,
      ...upStatements.map((s) => `    ${s}`),
      `  }`,
      ``,
      `  async down({ query }: MigrationContext): Promise<void> {`,
      ...downStatements.map((s) => `    ${s}`),
      `  }`,
      `}`,
      ``,
    ].join("\n");
  }

  /**
   * Returns pure SQL statements (up and down) without wrapping in `await query(...)`.
   * Useful for previewing what the migration would do without generating code.
   */
  dryRun(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): { up: string[]; down: string[] } {
    return {
      up: this.buildUpSql(diff, dialect),
      down: this.buildDownSql(diff, dialect),
    };
  }

  /**
   * Writes the migration file to disk.
   * Filename: {outputDir}/{timestamp}_{name}.ts
   */
  async save(content: string, outputDir: string, name?: string): Promise<string> {
    await mkdir(outputDir, { recursive: true });
    const timestamp = Date.now();
    const suffix = name ? name.replace(/\s+/g, "_") : "auto_migration";
    const fileName = `${timestamp}_${suffix}.ts`;
    const filePath = join(outputDir, fileName);
    await writeFile(filePath, content, "utf-8");
    return filePath;
  }

  // ─────────────────────────────────────────────────
  // Pure SQL generation (used by both generate and dryRun)
  // ─────────────────────────────────────────────────

  /**
   * ALTER TABLE ... ADD COLUMN statements for @ComputedColumn additions,
   * rendered through the shared ColumnDefinitionBuilder — the same
   * generated-column definition the runtime synchronize path applies.
   */
  private computedAddSql(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    if (!diff.addComputedColumns?.length) return [];
    const builder = createColumnDefinitionBuilder(
      dialect,
      undefined,
      this.capabilities,
    );
    return diff.addComputedColumns.map(
      (change) =>
        `ALTER TABLE ${this.escapeTable(change.tableName, change.schema, dialect)} ADD COLUMN ${builder.buildComputedColumnDef(
          change.column,
          { columnName: change.column.name, tableName: change.tableName },
        )}`,
    );
  }

  /** Reverse of {@link computedAddSql}: drop the added generated columns. */
  private computedDropSql(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    return (diff.addComputedColumns ?? []).map(
      (change) =>
        `ALTER TABLE ${this.escapeTable(change.tableName, change.schema, dialect)} DROP COLUMN ${this.escapeId(change.column.name, dialect)}`,
    );
  }

  /**
   * SQLite: the diff without the changes of the tables it recreates
   * (`rebuildTables`), since each rebuild makes all of its table's changes,
   * and the rebuilds themselves. Other dialects get the diff as it is.
   */
  private splitRebuilds(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): { diff: SchemaDiffResult; rebuilds: TableRebuild[] } {
    const rebuilds = dialect === "sqlite" ? (diff.rebuildTables ?? []) : [];
    if (rebuilds.length === 0) return { diff, rebuilds };
    const rebuilt = new Set(rebuilds.map((rebuild) => rebuild.tableName));
    const rest = <T extends { tableName: string }>(changes: T[] | undefined) =>
      changes?.filter((change) => !rebuilt.has(change.tableName));
    return {
      rebuilds,
      diff: {
        ...diff,
        addColumns: rest(diff.addColumns)!,
        alterColumns: rest(diff.alterColumns)!,
        renamedColumns: rest(diff.renamedColumns),
        addComputedColumns: rest(diff.addComputedColumns),
        alterDefaults: rest(diff.alterDefaults),
        addIndexes: rest(diff.addIndexes),
        dropIndexes: rest(diff.dropIndexes),
        addForeignKeys: rest(diff.addForeignKeys),
        alterForeignKeys: rest(diff.alterForeignKeys),
        dropForeignKeys: rest(diff.dropForeignKeys),
      },
    };
  }

  /**
   * SQLite: the statements that recreate the tables of `rebuilds`, the way
   * SQLite's documentation describes: create the new table under another
   * name, copy the rows, drop the old table, rename the new one, then create
   * its indexes and triggers again. Views are dropped around them, since
   * SQLite cannot rename a table while a view refers to its name.
   *
   * up() builds each table as its entity declares it. Columns the entity
   * does not declare, foreign keys it does not declare (except those in
   * `dropForeignKeys`) and UNIQUE constraints come along as the database had
   * them. down() builds the
   * table from the CREATE TABLE statement the database had.
   */
  private rebuildSql(
    diff: SchemaDiffResult,
    rebuilds: TableRebuild[],
    direction: "up" | "down",
  ): string[] {
    if (rebuilds.length === 0) return [];
    const views = diff.rebuildViews ?? [];
    const ordered = direction === "up" ? rebuilds : [...rebuilds].reverse();
    return [
      ...[...views].reverse().map((view) => `DROP VIEW IF EXISTS ${sqliteId(view.name)}`),
      ...ordered.flatMap((rebuild) =>
        direction === "up"
          ? this.rebuildUpSql(rebuild, diff)
          : this.rebuildDownSql(rebuild, diff),
      ),
      ...views.map((view) => view.definition),
    ];
  }

  /** {@link rebuildSql} as migration statements, each table with a comment. */
  private rebuildStatements(
    diff: SchemaDiffResult,
    rebuilds: TableRebuild[],
    direction: "up" | "down",
  ): string[] {
    if (rebuilds.length === 0) return [];
    const stmts: string[] = [];
    if (direction === "up") {
      for (const rebuild of rebuilds) {
        stmts.push(
          `// ${rebuild.tableName}: recreated, since SQLite cannot change a column's type, nullability or default, or a foreign key, in place`,
        );
        if (/\b(CHECK|COLLATE)\b/i.test(rebuild.definition)) {
          stmts.push(
            `// ${rebuild.tableName}: the new table has no CHECK constraint or COLLATE clause the old one had. Add them to its CREATE TABLE below.`,
          );
        }
      }
    }
    for (const sqlStr of this.rebuildSql(diff, rebuilds, direction)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }
    return stmts;
  }

  /** up(): `rebuild`'s table, recreated as its entity declares it. */
  private rebuildUpSql(rebuild: TableRebuild, diff: SchemaDiffResult): string[] {
    const sg = this.schemaGenerator("sqlite", diff);
    const { entity, tableName } = rebuild;
    const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
    const renames = (diff.renamedColumns ?? []).filter(
      (rename) => rename.tableName === tableName,
    );
    const computed = sg.computedColumnNames(entity);
    const declared = sg.columnNames(entity);
    const isDeclared = (name: string) =>
      [...declared, ...computed].some(same(name)) ||
      renames.some((rename) => same(rename.oldColumnName)(name));
    const kept = rebuild.columns.filter((column) => !isDeclared(column.name));
    for (const column of kept) {
      if (column.hidden === 2 || column.hidden === 3 || column.primaryKey > 0) {
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_OPERATION,
          `Cannot recreate the SQLite table "${tableName}": ${entity.name} does not declare its ${column.primaryKey > 0 ? "primary key" : "generated"} column "${column.name}"`,
          `Declare the column on ${entity.name}, or write the migration that recreates "${tableName}" by hand.`,
        );
      }
    }
    // The new table has its renamed columns under their new names, so a key or
    // a UNIQUE constraint that comes along names them that way.
    const renamed = this.renamedColumn(rebuild, diff);
    const { kept: keptForeignKeys } = this.undeclaredForeignKeys(rebuild, diff);
    const temporary = rebuildName(tableName);
    const create = sg.generateSqliteRebuildDDL(
      entity,
      temporary,
      kept.map(
        (column) =>
          `${sqliteId(column.name)}${column.type ? ` ${column.type}` : ""}${column.notNull ? " NOT NULL" : ""}${column.defaultValue !== null ? ` DEFAULT ${column.defaultValue}` : ""}`,
      ),
      [
        ...keptForeignKeys.map(sqliteForeignKeyClause),
        ...rebuild.uniqueConstraints.map(
          (columns) => `UNIQUE (${columns.map(renamed).map(sqliteId).join(", ")})`,
        ),
      ],
    );

    // Each declared column takes the column it was, under its old name when
    // renamed; a column this migration adds takes its default.
    const copied: Array<[string, string]> = [];
    for (const name of declared) {
      const from =
        renames.find((rename) => same(rename.newColumnName)(name))?.oldColumnName ?? name;
      const source = rebuild.columns.find((column) => same(column.name)(from));
      if (source) copied.push([name, source.name]);
    }
    for (const column of kept) copied.push([column.name, column.name]);

    // Indexes: the entity's, then the others, except those the diff drops.
    const ownIndexes = sg
      .tableEntities(entity)
      .flatMap((mapped) => sg.generateIndexDefs(mapped))
      .filter((index, i, all) => all.findIndex((other) => same(other.name)(index.name)) === i);
    const dropped = (diff.dropIndexes ?? []).filter((change) => change.tableName === tableName);
    const otherIndexes = rebuild.indexes
      .filter(
        (index) =>
          !ownIndexes.some((own) => same(own.name)(index.name)) &&
          !dropped.some((change) => same(change.indexName)(index.name)),
      )
      .map((index) => {
        const touched = index.columns?.some((column) => renamed(column) !== column);
        if (!touched || /\bWHERE\b/i.test(index.definition)) return index.definition;
        const unique = /^\s*CREATE\s+UNIQUE\b/i.test(index.definition) ? "UNIQUE " : "";
        const columns = index.columns!.map(renamed);
        return `CREATE ${unique}INDEX ${sqliteId(index.name)} ON ${sqliteId(tableName)} (${columns.map(sqliteId).join(", ")})`;
      });

    return [
      create,
      ...this.copyRowsSql(temporary, tableName, copied, /\bAUTOINCREMENT\b/i.test(create)),
      ...ownIndexes.map((index) => index.ddl),
      ...otherIndexes,
      ...rebuild.triggers.map((trigger) => trigger.definition),
    ];
  }

  /** The name a column of `rebuild`'s table has once its renames ran. */
  private renamedColumn(rebuild: TableRebuild, diff: SchemaDiffResult): (column: string) => string {
    const renames = (diff.renamedColumns ?? []).filter(
      (rename) => rename.tableName === rebuild.tableName,
    );
    return (column) =>
      renames.find((rename) => sameName(rename.oldColumnName, column))?.newColumnName ?? column;
  }

  /**
   * The foreign keys of `rebuild`'s table that its entity does not declare,
   * on the renamed columns: those the new table keeps, and those a declared
   * key replaces. Of the composite key a JOINED child shares with its root,
   * earlier versions declared the first column only, and SQLite refuses every
   * write to a table with such a key.
   */
  private undeclaredForeignKeys(
    rebuild: TableRebuild,
    diff: SchemaDiffResult,
  ): { kept: SqliteForeignKey[]; replaced: SqliteForeignKey[] } {
    const renamed = this.renamedColumn(rebuild, diff);
    const declared = this.schemaGenerator("sqlite", diff).declaredForeignKeys(rebuild.entity);
    const kept: SqliteForeignKey[] = [];
    const replaced: SqliteForeignKey[] = [];
    const dropped = (diff.dropForeignKeys ?? []).filter(
      (change) => change.tableName === rebuild.tableName,
    );
    for (const current of rebuild.foreignKeys) {
      const isDropped = dropped.some(
        (change) =>
          sameName(change.referencedTable, current.referencedTable) &&
          change.columns.length === current.columns.length &&
          change.columns.every((column, i) => sameName(column, current.columns[i])),
      );
      if (isDropped) continue;
      const fk = { ...current, columns: current.columns.map(renamed) };
      const over = declared.filter(
        (key) =>
          sameName(fk.referencedTable, key.referencedTable) &&
          fk.columns.every((column, i) => sameName(column, key.columns[i] ?? "")),
      );
      if (over.some((key) => key.columns.length === fk.columns.length)) continue;
      const isReplaced =
        fk.columns.length === 1 &&
        fk.onDelete === "NO ACTION" &&
        fk.onUpdate === "NO ACTION" &&
        over.some((key) => sameName(fk.referencedColumns[0] ?? "", key.referencedColumns[0]));
      (isReplaced ? replaced : kept).push(fk);
    }
    return { kept, replaced };
  }

  /**
   * Whether down() can end with `PRAGMA foreign_key_check`. It fails on a key
   * that references no unique columns, which a table up() recreated without
   * it has again.
   */
  private canCheckOldKeys(rebuilds: TableRebuild[], diff: SchemaDiffResult): boolean {
    return rebuilds.every(
      (rebuild) => this.undeclaredForeignKeys(rebuild, diff).replaced.length === 0,
    );
  }

  /** down(): `rebuild`'s table, recreated from the statement it had. */
  private rebuildDownSql(rebuild: TableRebuild, diff: SchemaDiffResult): string[] {
    const sg = this.schemaGenerator("sqlite", diff);
    const { entity, tableName } = rebuild;
    const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
    const renames = (diff.renamedColumns ?? []).filter(
      (rename) => rename.tableName === tableName,
    );
    const computed = sg.computedColumnNames(entity);
    // The columns up() left: the declared ones and those it kept.
    const present = [
      ...sg.columnNames(entity),
      ...rebuild.columns
        .map((column) => column.name)
        .filter(
          (name) =>
            !sg.columnNames(entity).some(same(name)) &&
            !computed.some(same(name)) &&
            !renames.some((rename) => same(rename.oldColumnName)(name)),
        ),
    ];
    const copied: Array<[string, string]> = [];
    for (const column of rebuild.columns) {
      if (column.hidden === 2 || column.hidden === 3) continue;
      const from =
        renames.find((rename) => same(rename.oldColumnName)(column.name))?.newColumnName ??
        column.name;
      const source = present.find(same(from));
      if (source) copied.push([column.name, source]);
    }
    const temporary = rebuildName(tableName);
    return [
      renameCreateTable(rebuild.definition, tableName, temporary),
      ...this.copyRowsSql(
        temporary,
        tableName,
        copied,
        /\bAUTOINCREMENT\b/i.test(rebuild.definition),
      ),
      ...rebuild.indexes.map((index) => index.definition),
      ...rebuild.triggers.map((trigger) => trigger.definition),
    ];
  }

  /**
   * Copies the rows of `table` into `temporary`, `[to, from]` column by
   * column, then puts `temporary` in its place. With AUTOINCREMENT, the
   * table's sequence comes along, so a deleted row's id is not handed out
   * again.
   */
  private copyRowsSql(
    temporary: string,
    table: string,
    copied: Array<[string, string]>,
    autoIncrement: boolean,
  ): string[] {
    const into = copied.map(([to]) => sqliteId(to)).join(", ");
    const from = copied.map(([, source]) => sqliteId(source)).join(", ");
    const literal = (name: string) => `'${name.replace(/'/g, "''")}'`;
    return [
      ...(copied.length > 0
        ? [`INSERT INTO ${sqliteId(temporary)} (${into}) SELECT ${from} FROM ${sqliteId(table)}`]
        : []),
      ...(autoIncrement
        ? [
            `DELETE FROM sqlite_sequence WHERE name = ${literal(temporary)}`,
            `INSERT INTO sqlite_sequence (name, seq) SELECT ${literal(temporary)}, seq FROM sqlite_sequence WHERE name = ${literal(table)}`,
          ]
        : []),
      `DROP TABLE ${sqliteId(table)}`,
      `ALTER TABLE ${sqliteId(temporary)} RENAME TO ${sqliteId(table)}`,
    ];
  }

  /**
   * SQLite: `sqls` in a transaction of the migration's own, with foreign
   * keys off, as a migration that recreates a table needs them; SQLite turns
   * them off only outside a transaction. `PRAGMA foreign_key_check` finds any
   * row the change left pointing at no row before the commit.
   */
  private inOwnTransaction(sqls: string[], rebuilds: TableRebuild[], check = true): string[] {
    if (rebuilds.length === 0) return sqls;
    return [
      "PRAGMA foreign_keys = OFF",
      "BEGIN",
      ...sqls,
      ...(check ? ["PRAGMA foreign_key_check"] : []),
      "COMMIT",
      "PRAGMA foreign_keys = ON",
    ];
  }

  /**
   * {@link inOwnTransaction} as migration code: it rolls back on an error,
   * fails on a row `PRAGMA foreign_key_check` reports, and puts foreign keys
   * back the way they were.
   */
  private inOwnTransactionStatements(
    stmts: string[],
    rebuilds: TableRebuild[],
    check = true,
  ): string[] {
    if (rebuilds.length === 0) return stmts;
    return [
      "const [{ foreign_keys: foreignKeys }] = await query(`PRAGMA foreign_keys`);",
      "await query(`PRAGMA foreign_keys = OFF`);",
      "try {",
      "  await query(`BEGIN`);",
      "  try {",
      ...stmts.map((stmt) => `    ${stmt}`),
      ...(check
        ? [
            "    const violations = await query(`PRAGMA foreign_key_check`);",
            "    if (violations.length > 0) {",
            "      throw new Error(`Rows point at no row through a foreign key: ${JSON.stringify(violations)}`);",
            "    }",
          ]
        : []),
      "    await query(`COMMIT`);",
      "  } catch (error) {",
      "    await query(`ROLLBACK`);",
      "    throw error;",
      "  }",
      "} finally {",
      "  await query(`PRAGMA foreign_keys = ${foreignKeys}`);",
      "}",
    ];
  }

  /**
   * With a diff, it writes a table that several entities are mapped to as one
   * (`sharedTables`); without, what each entity declares itself.
   */
  private schemaGenerator(dialect: SchemaDialect, diff?: SchemaDiffResult): SchemaGenerator {
    return new SchemaGenerator({
      sharedTables: diff?.sharedTables,
      dialect,
      schema: this.schema,
      capabilities: this.capabilities,
      namingStrategy: this.namingStrategy,
    });
  }

  /** The join tables to create, by owning entity. */
  private newJoinTables(diff: SchemaDiffResult): {
    owners: ClazzType<any>[];
    names: Set<string>;
  } {
    const changes = diff.addJoinTables ?? [];
    return {
      owners: [...new Set(changes.map((change) => change.ownerEntity))],
      names: new Set(changes.map((change) => change.tableName)),
    };
  }

  /**
   * Everything a new table is created with — what `synchronize` creates for
   * it: the table, its indexes, then the foreign keys once every table
   * exists, then the `@ManyToMany` join tables. A migration that stopped at
   * CREATE TABLE left a schema the next diff reported as in sync, since
   * indexes and constraints are not compared on an existing table.
   */
  private newTableUpSql(diff: SchemaDiffResult, dialect: SchemaDialect): string[] {
    const sg = this.schemaGenerator(dialect, diff);
    const entities = this.sortTablesByDependency(diff).map((table) =>
      this.requireEntityClass(diff, table),
    );
    const sqls: string[] = entities.map((entity) =>
      sg.generateCreateTableDDL(entity),
    );
    for (const entity of entities) {
      const names = new Set<string>();
      for (const mapped of sg.tableEntities(entity)) {
        // An index that two entities of the table declare is the first one's.
        const defs = tableIndexEntities(mapped)
          .flatMap((indexed) => sg.generateIndexDefs(indexed))
          .filter((def) => !names.has(def.name));
        for (const def of defs) names.add(def.name);
        sqls.push(...defs.map((def) => def.ddl));
      }
    }
    for (const entity of entities) {
      sqls.push(...sg.generateForeignKeyDDL(entity));
    }
    const joinTables = this.newJoinTables(diff);
    sqls.push(
      ...sg.generateManyToManyJoinTableDDL(joinTables.owners, joinTables.names),
      ...sg.generateManyToManyForeignKeyDDL(joinTables.owners, joinTables.names),
    );
    return [...new Set(sqls)];
  }

  /**
   * Reverse of the existing-table part of up(): the constraints, then the
   * indexes, each in reverse order.
   *
   * MySQL / MariaDB keep an index for every foreign key. When a new index can
   * serve a constraint the table already had, the server drops the index it
   * made for the constraint and uses the new one, and then refuses to drop
   * the new one ("needed in a foreign key constraint"). Such an index is
   * dropped with the constraint taken off and put back around it; the
   * constraint gets its own index again, as before up().
   */
  private existingTableDownSql(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const objects = this.existingTableObjects(diff, dialect).reverse();
    return objects.flatMap((object) =>
      object.kind === "index"
        ? this.dropIndexAroundForeignKeys(
            object.def.drop,
            object.entity,
            object.def.columns,
            diff,
            dialect,
          )
        : [object.def.drop],
    );
  }

  /**
   * `drop` for an index, on MySQL with the declared foreign keys whose column
   * leads the index taken off and put back around it (see
   * {@link existingTableDownSql}). A constraint this migration adds is left
   * out: it is not there yet when up() drops, and down() takes it off before.
   */
  private dropIndexAroundForeignKeys(
    drop: string,
    entity: ClazzType<any>,
    columns: string[] | undefined,
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const leading = columns?.[0]?.toLowerCase();
    if (dialect !== "mysql" || leading === undefined) return [drop];
    const added = new Set(
      (diff.addForeignKeys ?? []).map((change) => change.constraintName),
    );
    const constraints = this.schemaGenerator(dialect, diff)
      .generateForeignKeyDefs(tableOwnerEntity(entity))
      .filter(
        (fk) => !added.has(fk.name) && fk.columns?.[0]?.toLowerCase() === leading,
      );
    return [
      ...constraints.map((fk) => fk.drop),
      drop,
      ...constraints.map((fk) => fk.ddl),
    ];
  }

  /**
   * up(): the indexes the diff drops from existing tables (`dropIndexes`),
   * before the indexes it adds, which may reuse a dropped name.
   */
  private droppedIndexUpSql(
    change: IndexDropChange,
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const drop =
      dialect === "mysql"
        ? `DROP INDEX ${this.escapeId(change.indexName, dialect)} ON ${this.escapeTable(change.tableName, change.schema, dialect)}`
        : `DROP INDEX IF EXISTS ${this.escapeTable(change.indexName, change.schema, dialect)}`;
    return this.dropIndexAroundForeignKeys(
      drop,
      change.entity,
      change.columns,
      diff,
      dialect,
    );
  }

  /**
   * Reverse of {@link newTableUpSql}: the join tables, then the foreign keys
   * of the new tables — so that tables referencing each other can go in any
   * order — then the tables, dependents first. SQLite declares its foreign
   * keys inside the table, so there the order alone has to do.
   */
  private newTableDownSql(diff: SchemaDiffResult, dialect: SchemaDialect): string[] {
    const sg = this.schemaGenerator(dialect, diff);
    const sqls: string[] = [];
    const joinTables = this.newJoinTables(diff);
    sqls.push(
      ...sg.generateManyToManyDropDDL(joinTables.owners, joinTables.names),
    );

    const tables = [...this.sortTablesByDependency(diff)].reverse();
    if (dialect !== "sqlite") {
      for (const table of tables) {
        const entity = diff.addTableEntityMap?.[table];
        if (!entity) continue;
        const wrapped = this.escapeTable(
          table,
          this.addedTableSchema(diff, table, dialect),
          dialect,
        );
        for (const fkName of sg.foreignKeyNames(entity)) {
          sqls.push(
            dialect === "mysql"
              ? `ALTER TABLE ${wrapped} DROP FOREIGN KEY ${this.escapeId(fkName, dialect)}`
              : `ALTER TABLE ${wrapped} DROP CONSTRAINT IF EXISTS ${this.escapeId(fkName, dialect)}`,
          );
        }
      }
    }
    for (const table of tables) {
      sqls.push(
        `DROP TABLE IF EXISTS ${this.escapeTable(table, this.addedTableSchema(diff, table, dialect), dialect)}`,
      );
    }
    return sqls;
  }

  /**
   * The indexes and foreign key constraints the diff found missing on tables
   * that already exist (`addIndexes`, `addForeignKeys`), in the order a new
   * table gets them: the indexes, then the constraints.
   */
  private existingTableObjects(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): ExistingTableObject[] {
    const sg = this.schemaGenerator(dialect, diff);
    const objects: ExistingTableObject[] = [];
    for (const change of diff.addIndexes ?? []) {
      objects.push({
        kind: "index",
        entity: change.entity,
        def: this.requireTableObject(
          sg.generateIndexDefs(change.entity),
          "index",
          change.indexName,
          change.tableName,
          change.entity,
        ),
      });
    }
    for (const change of diff.addForeignKeys ?? []) {
      if (dialect === "sqlite") {
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_OPERATION,
          `Cannot add foreign key constraint "${change.constraintName}" to the existing SQLite table "${change.tableName}"`,
          `SQLite declares foreign keys only in CREATE TABLE. SchemaDiff.diff() never reports one for SQLite; remove it from addForeignKeys, or recreate the table by hand.`,
        );
      }
      objects.push({
        kind: "foreignKey",
        entity: change.entity,
        def: this.requireTableObject(
          sg.generateForeignKeyDefs(change.entity),
          "foreign key constraint",
          change.constraintName,
          change.tableName,
          change.entity,
        ),
      });
    }
    return objects;
  }

  /**
   * The definition named in a diff entry. The diff only names the index or
   * constraint, so the generator renders it again from the entity, under its
   * own naming strategy.
   */
  private requireTableObject(
    defs: TableObjectDef[],
    kind: string,
    name: string,
    tableName: string,
    entity: ClazzType<any>,
  ): TableObjectDef {
    const def = defs.find((candidate) => candidate.name === name);
    if (!def) {
      throw new OrmError(
        OrmErrorCode.SCHEMA_ERROR,
        `Cannot generate ${kind} "${name}" on "${tableName}": ${entity.name} declares no ${kind} by that name`,
        `SchemaDiff.diff() names indexes and constraints with the namingStrategy in its options. Pass the same naming strategy to SchemaDiffMigrationGenerator.`,
      );
    }
    return def;
  }

  private buildUpSql(
    input: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const { diff, rebuilds } = this.splitRebuilds(input, dialect);
    this.assertAlterColumnsSupported(diff, dialect);
    const sqls: string[] = [];

    // ENUM type changes (PostgreSQL only — must come before CREATE TABLE)
    for (const ec of diff.enumChanges ?? []) {
      sqls.push(...this.buildEnumUpSql(ec, dialect));
    }

    // Foreign keys a declared one replaces, first: a column's type cannot
    // change while a constraint joins it to one of the old type.
    for (const change of diff.dropForeignKeys ?? []) {
      sqls.push(this.replacedForeignKeySql(change, "up", dialect));
    }

    // Rename columns, before the changes made under their new names
    for (const rename of diff.renamedColumns ?? []) {
      sqls.push(this.buildRenameColumnSql(rename, dialect));
    }

    // Add columns
    for (const col of diff.addColumns) {
      sqls.push(this.buildAddColumnSql(col, dialect));
    }

    // Add computed (generated) columns
    sqls.push(...this.computedAddSql(diff, dialect));

    // Alter columns (type and/or nullability; SQLite cannot alter — skipped)
    sqls.push(...this.alterColumnsSql(diff, "up", dialect));

    // New tables, with their indexes, foreign keys and join tables, once the
    // columns they reference have their new names and types
    sqls.push(...this.newTableUpSql(diff, dialect));

    // SQLite: tables recreated with all of their changes
    sqls.push(...this.rebuildSql(input, rebuilds, "up"));

    // Column defaults, once the columns have their new types
    for (const change of diff.alterDefaults ?? []) {
      sqls.push(this.alterDefaultSql(change, "up", dialect));
    }

    // Indexes dropped from existing tables, before any that reuses a name
    for (const change of diff.dropIndexes ?? []) {
      sqls.push(...this.droppedIndexUpSql(change, diff, dialect));
    }

    // Indexes and foreign keys of existing tables, once their columns exist
    sqls.push(
      ...this.existingTableObjects(diff, dialect).map((object) => object.def.ddl),
    );

    // Foreign keys whose onDelete / onUpdate changed: dropped, added again
    for (const change of diff.alterForeignKeys ?? []) {
      sqls.push(...this.alterForeignKeySql(change, "up", dialect));
    }

    // Drop tables
    for (const table of diff.dropTables) {
      sqls.push(`DROP TABLE IF EXISTS ${this.escapeId(table, dialect)}`);
    }

    return this.inOwnTransaction(sqls, rebuilds);
  }

  /**
   * `ALTER TABLE … ADD COLUMN` for an added column, with its declared
   * `@Column({ default })` as CREATE TABLE renders it (an expression default
   * is left out on SQLite, which rejects it on ADD COLUMN).
   */
  private buildAddColumnSql(col: ColumnChange, dialect: SchemaDialect): string {
    const typeStr = this.renderColumnType(col, dialect);
    const nullability = col.nullable === false ? "NOT NULL" : "NULL";
    const defaultClause = addColumnDefaultClause(col.defaultValue, dialect);
    return `ALTER TABLE ${this.escapeTable(col.tableName, col.schema, dialect)} ADD COLUMN ${this.escapeId(col.columnName, dialect)} ${typeStr} ${nullability}${defaultClause}`;
  }

  private buildDownSql(
    input: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const { diff, rebuilds } = this.splitRebuilds(input, dialect);
    const sqls: string[] = [];

    // Reverse of the indexes and foreign keys added to existing tables, first:
    // a column cannot be dropped while a constraint uses it.
    sqls.push(...this.existingTableDownSql(diff, dialect));

    // Reverse of add columns
    for (const col of diff.addColumns) {
      sqls.push(
        `ALTER TABLE ${this.escapeTable(col.tableName, col.schema, dialect)} DROP COLUMN ${this.escapeId(col.columnName, dialect)}`,
      );
    }

    // Reverse of computed column adds
    sqls.push(...this.computedDropSql(diff, dialect));

    // SQLite: tables recreated as they were
    sqls.push(...this.rebuildSql(input, rebuilds, "down"));

    // Reverse of add tables, which may reference a column that changes back
    sqls.push(...this.newTableDownSql(diff, dialect));

    // Reverse of alter columns — restore previous type and nullability
    sqls.push(...this.alterColumnsSql(diff, "down", dialect));

    // Previous column defaults, once the columns have their old types
    for (const change of diff.alterDefaults ?? []) {
      sqls.push(this.alterDefaultSql(change, "down", dialect));
    }

    // Reverse of renames
    for (const rename of diff.renamedColumns ?? []) {
      sqls.push(
        this.buildRenameColumnSql(
          { ...rename, oldColumnName: rename.newColumnName, newColumnName: rename.oldColumnName },
          dialect,
        ),
      );
    }

    // Reverse of dropped indexes, once their columns are as before
    for (const change of diff.dropIndexes ?? []) {
      sqls.push(change.definition);
    }

    // Previous foreign key actions, after the index statements above: on
    // MySQL they add a constraint back as the entity declares it.
    for (const change of diff.alterForeignKeys ?? []) {
      sqls.push(...this.alterForeignKeySql(change, "down", dialect));
    }

    // Reverse of the replaced foreign keys, once their columns are as before
    for (const change of diff.dropForeignKeys ?? []) {
      sqls.push(this.replacedForeignKeySql(change, "down", dialect));
    }

    // Reverse of enum changes, last: up() creates a type before the columns
    // and tables that use it, and PostgreSQL refuses to drop a type in use.
    for (const ec of diff.enumChanges ?? []) {
      sqls.push(...this.buildEnumDownSql(ec, dialect));
    }

    return this.inOwnTransaction(sqls, rebuilds, this.canCheckOldKeys(rebuilds, input));
  }

  // ─────────────────────────────────────────────────
  // Statement generation (wraps SQL in await query(...))
  // ─────────────────────────────────────────────────

  private buildUpStatements(
    input: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const { diff, rebuilds } = this.splitRebuilds(input, dialect);
    this.assertAlterColumnsSupported(diff, dialect);
    const stmts: string[] = [];

    // ENUM type changes (PostgreSQL only — must come before CREATE TABLE)
    for (const ec of diff.enumChanges ?? []) {
      for (const sqlStr of this.buildEnumUpSql(ec, dialect)) {
        stmts.push(this.wrapSqlInQuery(sqlStr));
      }
    }

    // Foreign keys a declared one replaces, first, as in buildUpSql()
    for (const change of diff.dropForeignKeys ?? []) {
      stmts.push(
        change.constraintName === change.replacedBy
          ? `// ${change.constraintName}: ${change.entity.name} references another table or column, so it is added again below`
          : `// ${change.constraintName}: no entity declares it any more, and ${change.replacedBy} is on the same columns`,
        this.wrapSqlInQuery(this.replacedForeignKeySql(change, "up", dialect)),
      );
    }

    // Rename columns, before the changes made under their new names
    for (const rename of diff.renamedColumns ?? []) {
      stmts.push(this.wrapSqlInQuery(this.buildRenameColumnSql(rename, dialect)));
    }

    // Add columns
    for (const col of diff.addColumns) {
      stmts.push(this.wrapSqlInQuery(this.buildAddColumnSql(col, dialect)));
    }

    // Add computed (generated) columns
    for (const sqlStr of this.computedAddSql(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }

    // Alter columns (type and/or nullability)
    for (const sqlStr of this.alterColumnsSql(diff, "up", dialect)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }

    // New tables, with their indexes, foreign keys and join tables, once the
    // columns they reference have their new names and types
    for (const ddl of this.newTableUpSql(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(ddl));
    }

    // SQLite: tables recreated with all of their changes
    stmts.push(...this.rebuildStatements(input, rebuilds, "up"));

    // Column defaults, once the columns have their new types
    for (const change of diff.alterDefaults ?? []) {
      stmts.push(
        this.wrapSqlInQuery(
          this.alterDefaultSql(change, "up", dialect),
        ),
      );
    }

    // Renames the diff refused to guess: the ADD/DROP above is what the
    // entities declare, and the rename is offered as a commented-out
    // alternative for the author to choose instead.
    for (const candidate of diff.renameCandidates ?? []) {
      const why =
        candidate.reason === "ambiguous"
          ? `several dropped columns match: ${candidate.candidateColumns.join(", ")}`
          : `name differs from the dropped ${candidate.candidateColumns[0]}`;
      stmts.push(
        `// POSSIBLE RENAME (${why}) — uncomment INSTEAD of the ADD/DROP pair above if this is a rename:`,
      );
      for (const oldName of candidate.candidateColumns) {
        stmts.push(
          `// ${this.wrapSqlInQuery(
            this.buildRenameColumnSql(
              {
                tableName: candidate.tableName,
                schema: candidate.schema,
                oldColumnName: oldName,
                newColumnName: candidate.newColumnName,
                columnType: candidate.columnType,
              },
              dialect,
            ),
          )}`,
        );
      }
    }

    // Indexes dropped from existing tables, before any that reuses a name
    for (const change of diff.dropIndexes ?? []) {
      stmts.push(
        change.reason === "removed"
          ? `// ${change.indexName}: no entity declares this index any more`
          : `// ${change.indexName}: ${change.entity.name} declares it on other columns or with other uniqueness`,
      );
      for (const sqlStr of this.droppedIndexUpSql(change, diff, dialect)) {
        stmts.push(this.wrapSqlInQuery(sqlStr));
      }
    }

    // Indexes and foreign keys of existing tables, once their columns exist
    for (const object of this.existingTableObjects(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(object.def.ddl));
    }

    // Foreign keys whose onDelete / onUpdate changed: dropped, added again
    for (const change of diff.alterForeignKeys ?? []) {
      stmts.push(
        `// ${change.constraintName}: ${change.entity.name} declares other onDelete / onUpdate actions`,
      );
      for (const sqlStr of this.alterForeignKeySql(change, "up", dialect)) {
        stmts.push(this.wrapSqlInQuery(sqlStr));
      }
    }

    // Drop columns (dangerous — commented out)
    for (const col of diff.dropColumns) {
      for (const sqlStr of dropColumnSql(
        this.escapeTable(col.tableName, col.schema, dialect),
        col.columnName,
        col.blockingIndexes ?? [],
        dialect,
        (name) => this.escapeId(name, dialect),
      )) {
        stmts.push(`// ${this.wrapSqlInQuery(sqlStr)} // DANGEROUS: uncomment if sure`);
      }
    }

    // Drop tables
    for (const table of diff.dropTables) {
      stmts.push(
        `// ${this.wrapSqlInQuery(`DROP TABLE IF EXISTS ${this.escapeId(table, dialect)}`)} // DANGEROUS: uncomment if sure`,
      );
    }

    if (stmts.length === 0) {
      stmts.push("// No changes detected");
    }

    return this.inOwnTransactionStatements(stmts, rebuilds);
  }

  private buildDownStatements(
    input: SchemaDiffResult,
    dialect: SchemaDialect,
  ): string[] {
    const { diff, rebuilds } = this.splitRebuilds(input, dialect);
    const stmts: string[] = [];

    // Reverse of the indexes and foreign keys added to existing tables
    for (const sqlStr of this.existingTableDownSql(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }

    // Reverse of add columns — drop them
    for (const col of diff.addColumns) {
      stmts.push(
        this.wrapSqlInQuery(
          `ALTER TABLE ${this.escapeTable(col.tableName, col.schema, dialect)} DROP COLUMN ${this.escapeId(col.columnName, dialect)}`,
        ),
      );
    }

    // Reverse of computed column adds — drop them
    for (const sqlStr of this.computedDropSql(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }

    // SQLite: tables recreated as they were
    stmts.push(...this.rebuildStatements(input, rebuilds, "down"));

    // Reverse of new tables, which may reference a column that changes back
    for (const ddl of this.newTableDownSql(diff, dialect)) {
      stmts.push(this.wrapSqlInQuery(ddl));
    }

    // Reverse of alter columns — restore previous type and nullability
    for (const sqlStr of this.alterColumnsSql(diff, "down", dialect)) {
      stmts.push(this.wrapSqlInQuery(sqlStr));
    }

    // Previous column defaults, once the columns have their old types
    for (const change of diff.alterDefaults ?? []) {
      stmts.push(
        this.wrapSqlInQuery(
          this.alterDefaultSql(change, "down", dialect),
        ),
      );
    }

    // Reverse of renames
    for (const rename of diff.renamedColumns ?? []) {
      stmts.push(
        this.wrapSqlInQuery(
          this.buildRenameColumnSql(
            { ...rename, oldColumnName: rename.newColumnName, newColumnName: rename.oldColumnName },
            dialect,
          ),
        ),
      );
    }

    // Reverse of dropped indexes, once their columns are as before
    for (const change of diff.dropIndexes ?? []) {
      stmts.push(this.wrapSqlInQuery(change.definition));
    }

    // Previous foreign key actions, after the index statements above
    for (const change of diff.alterForeignKeys ?? []) {
      for (const sqlStr of this.alterForeignKeySql(change, "down", dialect)) {
        stmts.push(this.wrapSqlInQuery(sqlStr));
      }
    }

    // Reverse of the replaced foreign keys, once their columns are as before
    for (const change of diff.dropForeignKeys ?? []) {
      stmts.push(this.wrapSqlInQuery(this.replacedForeignKeySql(change, "down", dialect)));
    }

    // Reverse of enum changes, after the columns and tables that use them
    for (const ec of diff.enumChanges ?? []) {
      for (const sqlStr of this.buildEnumDownSql(ec, dialect)) {
        stmts.push(this.wrapSqlInQuery(sqlStr));
      }
    }

    // Reverse of drop columns — cannot restore automatically
    if (diff.dropColumns.length > 0) {
      stmts.push("// Cannot restore previously dropped columns automatically");
    }

    if (stmts.length === 0) {
      stmts.push("// No changes to revert");
    }

    return this.inOwnTransactionStatements(stmts, rebuilds, this.canCheckOldKeys(rebuilds, input));
  }

  // ─────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────

  /**
   * A table in `addTables` without an entity class in `addTableEntityMap` has
   * no column information, so no real CREATE TABLE can be produced — while the
   * down migration would still DROP the table. Failing here surfaces that at
   * generation time instead of shipping a migration that silently skips the
   * table. `SchemaDiff.diff()` always populates the map; only hand-built
   * diffs can hit this.
   */
  private requireEntityClass(
    diff: SchemaDiffResult,
    table: string,
  ): ClazzType<any> {
    const entityClass = diff.addTableEntityMap?.[table];
    if (!entityClass) {
      throw new OrmError(
        OrmErrorCode.SCHEMA_ERROR,
        `Cannot generate CREATE TABLE for "${table}": no entity class in diff.addTableEntityMap`,
        `SchemaDiff.diff() populates addTableEntityMap automatically. When building a SchemaDiffResult by hand, provide the entity class for "${table}", or remove it from addTables and write the CREATE TABLE migration manually.`,
      );
    }
    return entityClass;
  }

  /**
   * SQLite cannot ALTER a column's type or nullability. Previously the
   * generated migration carried a TODO comment (a silent no-op whose down()
   * still "reverted" nothing); now generation fails up front and points at a
   * manual table-recreate migration. Automated recreate support is tracked
   * separately.
   */
  private assertAlterColumnsSupported(
    diff: SchemaDiffResult,
    dialect: SchemaDialect,
  ): void {
    if (dialect === "sqlite" && (diff.alterDefaults?.length ?? 0) > 0) {
      const targets = diff.alterDefaults!.map(
        (change) =>
          `${this.escapeId(change.tableName, dialect)}.${this.escapeId(change.columnName, dialect)}`,
      );
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `SQLite cannot change a column's default. Affected: ${targets.join(", ")}`,
        `SchemaDiff.diff() never reports one for SQLite; remove it from alterDefaults, or recreate the table by hand.`,
      );
    }
    if (dialect !== "sqlite" || diff.alterColumns.length === 0) return;

    const targets = diff.alterColumns.map((col) => {
      const where = `${this.escapeId(col.tableName, dialect)}.${this.escapeId(col.columnName, dialect)}`;
      return col.typeChanged === false
        ? `${where} (nullability)`
        : `${where} (${col.currentType ?? "?"} -> ${this.renderColumnType(col, dialect)})`;
    });

    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support altering column type or nullability. Affected: ${targets.join(", ")}`,
      `Write a manual migration that recreates the table: create a new table with the desired schema, copy the data over, drop the old table, then rename the new one (see "Making Other Kinds Of Table Schema Changes" in the SQLite ALTER TABLE docs).`,
    );
  }

  /**
   * Generates ALTER TYPE / CREATE TYPE SQL for enum changes (PostgreSQL).
   */
  private buildEnumUpSql(ec: EnumChange, dialect: SchemaDialect): string[] {
    if (dialect !== "postgres") return [];
    const sqls: string[] = [];
    const escapedName = this.escapeId(ec.enumName, dialect);

    if (ec.isNew) {
      const valuesList = ec.addValues
        .map((v) => pgEnumLiteral(v))
        .join(", ");
      sqls.push(`CREATE TYPE ${escapedName} AS ENUM (${valuesList})`);
    } else {
      // Add new values with IF NOT EXISTS
      for (const val of ec.addValues) {
        const before = valueAfter(ec, val);
        sqls.push(
          `ALTER TYPE ${escapedName} ADD VALUE IF NOT EXISTS ${pgEnumLiteral(val)}` +
            (before === undefined ? "" : ` BEFORE ${pgEnumLiteral(before)}`),
        );
      }
      // Removed values: PostgreSQL cannot remove enum values — emit a warning comment
      if (ec.removeValues.length > 0) {
        sqls.push(
          `-- WARNING: Cannot remove enum values from ${escapedName}: ${ec.removeValues.join(", ")}. Recreate the type manually if needed.`,
        );
      }
    }

    return sqls;
  }

  /**
   * Generates down-migration SQL for enum changes.
   */
  private buildEnumDownSql(ec: EnumChange, dialect: SchemaDialect): string[] {
    if (dialect !== "postgres") return [];
    const sqls: string[] = [];
    const escapedName = this.escapeId(ec.enumName, dialect);

    if (ec.isNew) {
      // Reverse of CREATE TYPE — drop it
      sqls.push(`DROP TYPE IF EXISTS ${escapedName}`);
    } else {
      // Cannot reverse ALTER TYPE ADD VALUE in PostgreSQL — emit comment
      if (ec.addValues.length > 0) {
        sqls.push(
          `-- WARNING: Cannot reverse ALTER TYPE ADD VALUE for ${escapedName}. Recreate the type manually if needed.`,
        );
      }
    }

    return sqls;
  }

  /**
   * Wraps a SQL string in a template literal `await query(...)` call.
   * Uses backtick template literals to avoid issues with single/double quote escaping.
   */
  private wrapSqlInQuery(sqlStr: string): string {
    // Backslashes first: the generated file is a template literal, where a
    // backslash in the SQL would otherwise start a JavaScript escape.
    const escaped = sqlStr
      .replace(/\\/g, "\\\\")
      .replace(/`/g, "\\`")
      .replace(/\$/g, "\\$");
    return `await query(\`${escaped}\`);`;
  }

  private escapeId(name: string, dialect: SchemaDialect): string {
    if (dialect === "mysql") {
      return `\`${name.replace(/`/g, "``")}\``;
    }
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * `"schema"."table"` for a change on an entity pinned via
   * `@Entity({ schema })` — the migration runs outside any tenant context,
   * so a bare name would resolve in the default schema. Bare escaped name
   * for an unpinned table and on dialects without schemas.
   */
  private escapeTable(
    tableName: string,
    schema: string | undefined,
    dialect: SchemaDialect,
  ): string {
    if (schema && dialect === "postgres") {
      return `${this.escapeId(schema, dialect)}.${this.escapeId(tableName, dialect)}`;
    }
    return this.escapeId(tableName, dialect);
  }

  /**
   * Schema of a table in `addTables`, read from the entity it was diffed
   * for (`addTableEntityMap`), so the `down()` DROP TABLE matches the
   * `up()` CREATE TABLE that SchemaGenerator qualified.
   */
  private addedTableSchema(
    diff: SchemaDiffResult,
    table: string,
    dialect: SchemaDialect,
  ): string | undefined {
    if (dialect !== "postgres") return undefined;
    const entity = diff.addTableEntityMap?.[table];
    return entity ? getEntitySchema(entity) : undefined;
  }

  private buildRenameColumnSql(rename: RenamedColumn, dialect: SchemaDialect): string {
    const table = this.escapeTable(rename.tableName, rename.schema, dialect);
    const oldCol = this.escapeId(rename.oldColumnName, dialect);
    const newCol = this.escapeId(rename.newColumnName, dialect);

    if (dialect === "mysql" && this.capabilities && !this.capabilities.supportsRenameColumn) {
      // MySQL < 8.0: RENAME COLUMN not supported, use CHANGE COLUMN
      const colType = rename.columnType ?? "VARCHAR(255)";
      return `ALTER TABLE ${table} CHANGE COLUMN ${oldCol} ${newCol} ${colType}`;
    }

    const caps = this.capabilities as Record<string, boolean> | undefined;
    if (dialect === "sqlite" && caps && caps.supportsSqliteRenameColumn === false) {
      throw new UnsupportedFeatureError(
        "ALTER TABLE RENAME COLUMN",
        "SQLite 3.25.0+",
        this.versionString ?? "unknown",
      );
    }

    return `ALTER TABLE ${table} RENAME COLUMN ${oldCol} TO ${newCol}`;
  }

  private renderColumnType(col: ColumnChange, _dialect: SchemaDialect): string {
    let type = col.columnType ?? "VARCHAR(255)";

    // castType emits bare types (e.g. "VARCHAR", "DECIMAL"), so the declared
    // length/precision/scale must be reattached here — otherwise the generated
    // ALTER/ADD becomes "... VARCHAR" (MySQL 1064) and DECIMAL loses its scale.
    if (type.toUpperCase().startsWith("ENUM") && col.enumValues?.length) {
      const values = col.enumValues
        .map((v) => `'${escapeEnumValue(v)}'`)
        .join(",");
      type = `ENUM(${values})`;
    }

    return withDeclaredSize(type, col);
  }

  /**
   * A foreign key whose actions changed, dropped and added again: in up() as
   * the entity declares it, in down() as the database had it.
   */
  private alterForeignKeySql(
    change: ForeignKeyActionChange,
    direction: "up" | "down",
    dialect: SchemaDialect,
  ): string[] {
    if (dialect === "sqlite") {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `Cannot change foreign key constraint "${change.constraintName}" on the existing SQLite table "${change.tableName}"`,
        `SQLite declares foreign keys only in CREATE TABLE. SchemaDiff.diff() never reports one for SQLite; remove it from alterForeignKeys, or recreate the table by hand.`,
      );
    }
    const def = this.requireTableObject(
      this.schemaGenerator(dialect).generateForeignKeyDefs(change.entity),
      "foreign key constraint",
      change.constraintName,
      change.tableName,
      change.entity,
    );
    if (direction === "up") return [def.drop, def.ddl];
    const table =
      def.target ?? this.escapeTable(change.tableName, change.schema, dialect);
    return [
      def.drop,
      `ALTER TABLE ${table} ADD CONSTRAINT ${this.escapeId(change.constraintName, dialect)} ${change.definition}`,
    ];
  }

  /**
   * A foreign key a declared one replaces: dropped in up(), added back in
   * down() as the database had it.
   */
  private replacedForeignKeySql(
    change: ForeignKeyDropChange,
    direction: "up" | "down",
    dialect: SchemaDialect,
  ): string {
    if (dialect === "sqlite") {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `Cannot drop foreign key constraint "${change.constraintName}" from the existing SQLite table "${change.tableName}"`,
        `SQLite declares foreign keys only in CREATE TABLE. Diff with detectTableRebuilds, or recreate the table by hand.`,
      );
    }
    // The table as the statement that adds the declared constraint has it.
    const table =
      this.requireTableObject(
        this.schemaGenerator(dialect).generateForeignKeyDefs(change.entity),
        "foreign key constraint",
        change.replacedBy,
        change.tableName,
        change.entity,
      ).target ?? this.escapeTable(change.tableName, change.schema, dialect);
    const name = this.escapeId(change.constraintName, dialect);
    if (direction === "down") return `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${change.definition}`;
    return dialect === "mysql"
      ? `ALTER TABLE ${table} DROP FOREIGN KEY ${name}`
      : `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`;
  }

  /**
   * `ALTER COLUMN … SET DEFAULT` for a default change, or `DROP DEFAULT`
   * when that side has none: in up() the declared default, in down() the
   * catalog's previous one, which is SQL already.
   *
   * MySQL leaves a nullable column with no default at all after DROP
   * DEFAULT, where CREATE TABLE gives it DEFAULT NULL, so "none" is
   * `SET DEFAULT NULL` there.
   */
  private alterDefaultSql(
    change: ColumnDefaultChange,
    direction: "up" | "down",
    dialect: SchemaDialect,
  ): string {
    const target = `ALTER TABLE ${this.escapeTable(change.tableName, change.schema, dialect)} ALTER COLUMN ${this.escapeId(change.columnName, dialect)}`;
    const none =
      dialect === "mysql" && change.nullable
        ? `${target} SET DEFAULT NULL`
        : `${target} DROP DEFAULT`;
    if (direction === "down") {
      return change.currentDefault === undefined
        ? none
        : `${target} SET DEFAULT ${change.currentDefault}`;
    }
    const value = change.defaultValue;
    if (value === null) return none;
    const sqlValue =
      typeof value === "boolean" && dialect === "mysql"
        ? value
          ? "1"
          : "0"
        : renderDefaultValue(value, dialect);
    return `${target} SET DEFAULT ${sqlValue}`;
  }

  /**
   * The statements that change the columns, or change them back. On MySQL,
   * foreign keys that join changed columns are off around them.
   */
  private alterColumnsSql(
    diff: SchemaDiffResult,
    direction: "up" | "down",
    dialect: SchemaDialect,
  ): string[] {
    return columnChangeSteps(diff.alterColumns, diff.linkedColumns).flatMap((step) => [
      ...step.foreignKeys.map(dropLinkedForeignKeySql),
      ...step.columns.flatMap((col) =>
        direction === "up"
          ? this.alterColumnUpSql(col, dialect)
          : this.alterColumnDownSql(col, dialect),
      ),
      ...step.foreignKeys.map(addLinkedForeignKeySql),
    ]);
  }

  /**
   * Forward (up) ALTER statement(s) for a single column change. Returns raw SQL
   * (no `await query(...)` wrapper); unreachable for SQLite — the
   * assertAlterColumnsSupported guard throws first (the `[]` return is
   * defense-in-depth). On PostgreSQL a TYPE change and a nullability change
   * are independent actions — a nullability-only change
   * (`typeChanged === false`) skips the TYPE rewrite, which would force an
   * unnecessary full table rewrite. MySQL restates the whole column via
   * MODIFY COLUMN, which carries type and nullability together.
   */
  private alterColumnUpSql(col: ColumnChange, dialect: SchemaDialect): string[] {
    if (dialect === "sqlite") return [];
    const table = this.escapeTable(col.tableName, col.schema, dialect);
    const column = this.escapeId(col.columnName, dialect);

    if (dialect === "mysql") {
      return [
        `ALTER TABLE ${table} MODIFY COLUMN ${column} ${mySqlModifyDefinition(col, this.renderColumnType(col, dialect), "up")}`,
      ];
    }

    // PostgreSQL
    const out: string[] = [];
    if (col.typeChanged !== false) {
      const typeStr = this.renderColumnType(col, dialect);
      out.push(
        `ALTER TABLE ${table} ${postgresTypeActions(col, column, typeStr, "up").join(", ")}`,
      );
      out.push(...alterSequenceSql(col, typeStr));
    }
    const targetNullable = col.nullable !== false;
    if (
      col.currentNullable !== undefined &&
      col.currentNullable !== targetNullable
    ) {
      out.push(
        targetNullable
          ? `ALTER TABLE ${table} ALTER COLUMN ${column} DROP NOT NULL`
          : `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL`,
      );
    }
    return out;
  }

  /**
   * Reverse (down) ALTER statement(s) restoring the previous DB state of a
   * single column change. Unreachable for SQLite (see
   * assertAlterColumnsSupported). The previous nullability is reattached when
   * known (`currentNullable`), so a nullability change round-trips cleanly.
   */
  private alterColumnDownSql(col: ColumnChange, dialect: SchemaDialect): string[] {
    if (dialect === "sqlite") return [];
    const table = this.escapeTable(col.tableName, col.schema, dialect);
    const column = this.escapeId(col.columnName, dialect);

    if (dialect === "mysql") {
      return [
        `ALTER TABLE ${table} MODIFY COLUMN ${column} ${mySqlModifyDefinition(col, this.renderColumnType(col, dialect), "down")}`,
      ];
    }

    // PostgreSQL
    const out: string[] = [];
    if (col.typeChanged !== false) {
      const typeStr = col.currentColumnType ?? col.currentType ?? "VARCHAR(255)";
      out.push(
        `ALTER TABLE ${table} ${postgresTypeActions(col, column, typeStr, "down").join(", ")}`,
      );
      out.push(...alterSequenceSql(col, typeStr));
    }
    const targetNullable = col.nullable !== false;
    if (
      col.currentNullable !== undefined &&
      col.currentNullable !== targetNullable
    ) {
      out.push(
        col.currentNullable
          ? `ALTER TABLE ${table} ALTER COLUMN ${column} DROP NOT NULL`
          : `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL`,
      );
    }
    return out;
  }

  /**
   * Sort addTables by FK dependency order using topological sort (Kahn's algorithm).
   * Tables that are referenced by other tables are created first.
   */
  private sortTablesByDependency(diff: SchemaDiffResult): string[] {
    const addTables = diff.addTables;
    if (addTables.length <= 1 || !diff.addTableEntityMap) {
      return addTables;
    }

    const entityMap = diff.addTableEntityMap;
    const addTableSet = new Set(addTables.map((t) => t.toLowerCase()));

    // Build dependency graph: table -> set of tables it depends on
    const deps = new Map<string, Set<string>>();
    for (const table of addTables) {
      deps.set(table, new Set());
    }

    for (const table of addTables) {
      const entity = entityMap[table];
      if (!entity) continue;

      const mapped = diff.sharedTables?.find((entities) => entities.includes(entity)) ?? [entity];
      const referencedTables = mapped.flatMap((one) => this.getEntityDependencies(one));
      for (const ref of referencedTables) {
        if (addTableSet.has(ref.toLowerCase()) && ref.toLowerCase() !== table.toLowerCase()) {
          deps.get(table)!.add(ref);
        }
      }
    }

    // Kahn's algorithm: in-degree = number of dependencies (tables that must be created first)
    const inDegree = new Map<string, number>();
    for (const table of addTables) {
      inDegree.set(table, deps.get(table)!.size);
    }

    const queue: string[] = [];
    for (const table of addTables) {
      if (inDegree.get(table) === 0) {
        queue.push(table);
      }
    }

    const sorted: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      sorted.push(current);

      // For each table that depends on current, decrease its in-degree
      for (const [table, depSet] of deps) {
        if (depSet.has(current)) {
          depSet.delete(current);
          const newDegree = (inDegree.get(table) ?? 1) - 1;
          inDegree.set(table, newDegree);
          if (newDegree === 0) {
            queue.push(table);
          }
        }
      }
    }

    // Circular dependencies — append remaining tables in original order
    if (sorted.length < addTables.length) {
      for (const table of addTables) {
        if (!sorted.includes(table)) {
          sorted.push(table);
        }
      }
    }

    return sorted;
  }

  /**
   * The tables an entity's table references through a foreign key: its
   * ManyToOne and owning OneToOne targets, and a JOINED child's root.
   */
  private getEntityDependencies(entity: ClazzType<any>): string[] {
    const { foreignKeys } = collectTableForeignKeys(
      entity,
      "",
      collectTableColumns(entity),
      {
        resolver: generatorRelationResolver(),
        namingStrategy: DEPENDENCY_NAMING,
      },
    );
    return foreignKeys.map((fk) => fk.referencedTable);
  }
}

/** SQLite compares names without case. */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A SQLite identifier, double-quoted. */
function sqliteId(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** The name a table is built under while a migration recreates it. */
function rebuildName(table: string): string {
  return `__stingerloom_rebuild_${table}`;
}

/**
 * `definition`, a CREATE TABLE statement for `table`, creating `temporary`
 * instead.
 */
function renameCreateTable(definition: string, table: string, temporary: string): string {
  const head =
    /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(]+)\s*\(/i;
  const match = head.exec(definition);
  if (!match) {
    throw new OrmError(
      OrmErrorCode.SCHEMA_ERROR,
      `Cannot read the CREATE TABLE statement of the SQLite table "${table}"`,
      `down() recreates the table from it. Write that part of the migration by hand.`,
    );
  }
  return `CREATE TABLE ${sqliteId(temporary)} (${definition.slice(match[0].length)}`;
}
