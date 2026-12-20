/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { raw, Sql } from "../../utils/sqlTag";
import { IConnector } from "../../core/IConnector";
import { MysqlSchemaInterface } from "../mysql/BaseSchema";
import { ColumnType } from "../../decorators";
import { CreateTableForeignKey, DriverSession, ISqlDriver } from "../SqlDriver";
import { SqliteDataSource } from "./SqliteDataSource";
import { runInSessionTransaction } from "../runInSessionTransaction";
import type { ComputedColumnMetadata } from "../../decorators/ComputedColumn";
import { SchemaOptions } from "../../types/SchemaOption";
import { SchemaGenerator } from "../../core/generators/SchemaGenerator";
import { validateSavepointName } from "../../utils/validateSavepointName";
import { Logger } from "../../utils/Logger";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { SqliteColumnDefinitionBuilder } from "./SqliteColumnDefinitionBuilder";
import {
  buildCreateTableDefinitions,
  buildInlineForeignKeyClause,
} from "../createTableDefinitions";
import type { DriverQueryOptions } from "../../types/DriverQueryOptions";
import type { SqliteConnector } from "./SqliteConnector";
import { DbVersion } from "../DbVersion";
import { SqliteCapabilities } from "../DialectCapabilities";
import { resolveSqliteCapabilities } from "../resolveCapabilities";
import { UnsupportedFeatureError } from "../../errors/UnsupportedFeatureError";
import { sqliteQueryWithOptions } from "./sqliteQueryWithOptions";
import { SqliteTransactionGate } from "./SqliteTransactionGate";

/** The file locks `SqliteConnector` provides. */
interface FileLockConnector {
  acquireFileLock(lockId: string, timeoutMs: number): Promise<boolean>;
  releaseFileLock(lockId: string): Promise<void>;
}

/**
 * SQL driver implementation for SQLite.
 * Generates queries compatible with SQLite's DDL/DML syntax.
 *
 * SQLite has no schema concept and is a single-file database.
 * Identifier wrapping uses double quotes, matching PostgreSQL.
 */
export class SqliteDriver implements ISqlDriver {
  private readonly logger = new Logger("SqliteDriver");
  private readonly columnDefBuilder: SqliteColumnDefinitionBuilder;
  private readonly version: DbVersion;
  private readonly capabilities: SqliteCapabilities;

  constructor(
    private readonly connector: IConnector,
    version?: DbVersion,
  ) {
    this.version = version ?? connector?.getVersion?.() ?? DbVersion.UNKNOWN;
    this.capabilities = resolveSqliteCapabilities(this.version);
    this.columnDefBuilder = new SqliteColumnDefinitionBuilder(this.capabilities);
  }

  getVersion(): DbVersion {
    return this.version;
  }

  getCapabilities(): SqliteCapabilities {
    return this.capabilities;
  }

  /**
   * Checks whether the table exists.
   */
  hasTable(name: string) {
    return this.connector.query(
      sql`SELECT name FROM sqlite_master WHERE type='table' AND name=${name}`,
    );
  }

  executeRaw(sqlStr: string) {
    return this.connector.query(sqlStr);
  }

  runInTransaction<R>(work: (session: DriverSession) => Promise<R>): Promise<R> {
    return runInSessionTransaction(this.connector, new SqliteDataSource(this.connector), (connector) =>
      work({
        driver: new SqliteDriver(connector, this.version),
        query: (statement) => connector.query(statement as any),
      }),
    );
  }

  async queryWithOptions(query: Sql, options: DriverQueryOptions): Promise<any[]> {
    const sqliteConnector = this.connector as SqliteConnector;
    const db = await sqliteConnector.getConnection();
    return SqliteTransactionGate.of(db).run(() => sqliteQueryWithOptions(db, query, options));
  }

  /**
   * Adds a primary key to the table.
   * SQLite does not support adding a primary key via ALTER TABLE.
   * The table must be recreated; an error is thrown here for interface compatibility.
   */
  addPrimaryKey(_tableName: string, _columnName: string): Promise<any> {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support ALTER TABLE ADD PRIMARY KEY. Recreate the table instead.`,
    );
  }

  /**
   * Adds auto-increment to the table.
   * In SQLite, INTEGER PRIMARY KEY automatically acts as AUTOINCREMENT.
   */
  addAutoIncrement(_tableName: string, _columnName: string): Promise<any> {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support ALTER TABLE ADD AUTOINCREMENT. Recreate the table instead.`,
    );
  }

  /**
   * Drops the primary key from the table.
   * SQLite does not support dropping a primary key via ALTER TABLE.
   */
  dropPrimaryKey(_tableName: string): Promise<any> {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support ALTER TABLE DROP PRIMARY KEY. Recreate the table instead.`,
    );
  }

  /**
   * Adds a unique key to the table.
   */
  addUniqueKey(tableName: string, columnName: string) {
    const indexName = `uq_${tableName}_${columnName}`;
    return this.connector.query(
      `CREATE UNIQUE INDEX ${this.wrap(indexName)} ON ${this.wrap(tableName)} (${this.wrap(columnName)})`,
    );
  }

  /**
   * Drops the unique key from the table.
   */
  dropUniqueKey(tableName: string, columnName: string) {
    const indexName = `uq_${tableName}_${columnName}`;
    return this.connector.query(
      `DROP INDEX IF EXISTS ${this.wrap(indexName)}`,
    );
  }

  /**
   * Adds a column to the table.
   */
  addColumn(tableName: string, columnName: string, columnType: string) {
    return this.connector.query(
      `ALTER TABLE ${this.wrap(tableName)} ADD COLUMN ${this.wrap(columnName)} ${columnType}`,
    );
  }

  /**
   * Drops a column from the table.
   * DROP COLUMN is supported on SQLite 3.35.0+.
   */
  dropColumn(tableName: string, columnName: string) {
    if (!this.capabilities.supportsDropColumn) {
      throw new UnsupportedFeatureError(
        "ALTER TABLE DROP COLUMN",
        "SQLite 3.35.0+",
        this.version.toString(),
      );
    }
    return this.connector.query(
      `ALTER TABLE ${this.wrap(tableName)} DROP COLUMN ${this.wrap(columnName)}`,
    );
  }

  /**
   * Adds a foreign key.
   * SQLite does not support adding a foreign key via ALTER TABLE.
   * Foreign keys must be declared in the FOREIGN KEY clause when the table is created.
   */
  addForeignKey(
    _tableName: string,
    _columnName: string,
    _foreignTableName: string,
    _foreignColumnName: string,
    _constraintName?: string,
  ): Promise<any> {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support ALTER TABLE ADD FOREIGN KEY. Define foreign keys at table creation time instead.`,
    );
  }

  /**
   * Generates a foreign key name.
   * Produces a unique name based on a SHA1 hash to avoid name collisions and length limits.
   */
  generateForeignKeyName(
    sourceTable: string,
    targetTable: string,
    sourceColumn: string,
  ): string {
    return SchemaGenerator.generateForeignKeyName(sourceTable, sourceColumn, targetTable);
  }

  /**
   * Drops a foreign key.
   */
  dropForeignKey(_tableName: string, _columnName: string): Promise<any> {
    throw new OrmError(
      OrmErrorCode.UNSUPPORTED_OPERATION,
      `SQLite does not support ALTER TABLE DROP FOREIGN KEY. Recreate the table instead.`,
    );
  }

  /**
   * Adds an index.
   */
  addIndex(tableName: string, columnName: string, indexName: string) {
    return this.connector.query(
      `CREATE INDEX ${this.wrap(indexName)} ON ${this.wrap(tableName)} (${this.wrap(columnName)})`,
    );
  }

  /**
   * Checks whether the index exists.
   */
  hasIndex(tableName: string, indexName: string) {
    return this.connector.query(
      sql`SELECT COUNT(*) as count FROM sqlite_master WHERE type='index' AND tbl_name=${tableName} AND name=${indexName}`,
    );
  }

  /**
   * Drops an index.
   */
  dropIndex(tableName: string, indexName: string) {
    return this.connector.query(
      `DROP INDEX IF EXISTS ${this.wrap(indexName)}`,
    );
  }

  /**
   * Retrieves the schema (based on PRAGMA table_info).
   * Returns a MySQL-compatible shape (MysqlSchemaInterface).
   */
  getSchemas(tableName: string): Promise<MysqlSchemaInterface[]> {
    return this.connector.query(
      `PRAGMA table_info(${this.wrap(tableName)})`,
    );
  }

  /**
   * Retrieves the indexes.
   */
  getIndexes(tableName: string): Promise<MysqlSchemaInterface[]> {
    return this.connector.query(
      `PRAGMA index_list(${this.wrap(tableName)})`,
    );
  }

  /**
   * Retrieves the foreign keys.
   */
  getForeignKeys(tableName: string): Promise<MysqlSchemaInterface[]> {
    return this.connector.query(
      `PRAGMA foreign_key_list(${this.wrap(tableName)})`,
    );
  }

  /**
   * Retrieves the primary keys.
   */
  getPrimaryKeys(tableName: string): Promise<MysqlSchemaInterface[]> {
    return this.connector.query(
      `PRAGMA table_info(${this.wrap(tableName)})`,
    );
  }

  /**
   * Creates the table.
   */
  createTable(
    tableName: string,
    columns: SchemaOptions[],
    foreignKeys?: CreateTableForeignKey[],
    computedColumns?: ComputedColumnMetadata[],
  ) {
    const definitions = buildCreateTableDefinitions(
      this.columnDefBuilder,
      tableName,
      columns,
      computedColumns,
    );

    // SQLite cannot ALTER TABLE ADD FOREIGN KEY, so FK constraints must be
    // part of the CREATE TABLE statement. Referencing a table that is created
    // later in the same sync pass is fine — SQLite resolves parent tables at
    // DML time, not at CREATE time.
    for (const fk of foreignKeys ?? []) {
      definitions.push(
        buildInlineForeignKeyClause((name) => this.wrap(name), fk),
      );
    }

    const result = sql`CREATE TABLE IF NOT EXISTS ${raw(this.wrap(tableName))} (${raw(
      definitions.join(","),
    )})`;

    return this.connector.query(result.text);
  }

  /**
   * Wraps the identifier in double quotes and returns it (SQLite standard).
   * Any embedded `"` character is escaped as `""`.
   */
  wrap(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * ISqlDriver entry point for identifier quoting (see `wrap`).
   */
  escapeIdentifier(name: string): string {
    return this.wrap(name);
  }

  /**
   * SQLite has no schema concept, so this simply calls wrap().
   */
  wrapQualified(name: string): string {
    return this.wrap(name);
  }

  /**
   * Infers the database column type from the TypeScript type.
   */
  getColumnType(type: any): string {
    switch (type) {
      case String:
        return "TEXT";
      case Number:
        return "INTEGER";
      case Boolean:
        return "INTEGER";
      case Date:
        return "TEXT";
      case Buffer:
        return "BLOB";
      default:
        return "TEXT";
    }
  }

  /**
   * Converts a ColumnType to the corresponding SQLite column type.
   *
   * ## SQLite type mapping
   * SQLite has five storage classes: NULL, INTEGER, REAL, TEXT, BLOB.
   * The appropriate type is returned following SQLite's type affinity rules.
   *
   * | ColumnType | SQLite Type  |
   * |------------|--------------|
   * | varchar    | TEXT         |
   * | int        | INTEGER      |
   * | number     | INTEGER      |
   * | boolean    | INTEGER      |
   * | datetime   | TEXT         |
   * | date       | TEXT         |
   * | timestamp  | TEXT         |
   * | float      | REAL         |
   * | double     | REAL         |
   * | blob       | BLOB         |
   * | text       | TEXT         |
   * | longtext   | TEXT         |
   * | bigint     | BIGINT       |
   * | json       | TEXT         |
   * | jsonb      | TEXT         |
   * | char       | TEXT         |
   * | enum       | TEXT         |
   * | array      | TEXT         |
   */
  castType(type: ColumnType): string {
    return this.columnDefBuilder.castType(type);
  }

  public isMySqlFamily() {
    return false;
  }

  setQueryTimeout(ms: number): string {
    return `PRAGMA busy_timeout = ${Math.max(0, Math.floor(ms))}`;
  }

  supportsExplain(): boolean {
    return true;
  }

  buildExplainSql(selectSql: string): string {
    return `EXPLAIN QUERY PLAN ${selectSql}`;
  }

  buildUpsertSql(
    tableName: string,
    columns: string[],
    conflictColumns: string[],
    updateColumns: string[],
  ): string {
    if (!this.capabilities.supportsUpsert) {
      throw new UnsupportedFeatureError(
        "INSERT ... ON CONFLICT (upsert)",
        "SQLite 3.24.0+",
        this.version.toString(),
      );
    }
    const columnList = columns.map((c) => this.wrap(c)).join(", ");
    const valuePlaceholders = columns.map(() => "?").join(", ");
    const conflictList = conflictColumns.map((c) => this.wrap(c)).join(", ");
    const updateSet = updateColumns
      .map((col) => `${this.wrap(col)} = excluded.${this.wrap(col)}`)
      .join(", ");

    return `INSERT INTO ${this.wrap(tableName)} (${columnList}) VALUES (${valuePlaceholders}) ON CONFLICT (${conflictList}) DO UPDATE SET ${updateSet}`;
  }

  async hasColumn(tableName: string, columnName: string): Promise<boolean> {
    // table_xinfo, not table_info: generated columns are hidden from
    // table_info (hidden=2 VIRTUAL / hidden=3 STORED rows only appear in the
    // extended pragma), and hasColumn must see them.
    const rows: any[] = await this.connector.query(
      `PRAGMA table_xinfo(${this.wrap(tableName)})`,
    );
    if (!Array.isArray(rows)) return false;
    return rows.some(
      (r: any) => (r.name ?? "").toLowerCase() === columnName.toLowerCase(),
    );
  }

  async hasForeignKey(tableName: string, constraintName: string): Promise<boolean> {
    // SQLite does not support named FK constraints; always return false to allow idempotent re-creation attempts
    // SQLite ignores duplicate FK declarations without error, so this is safe.
    return false;
  }

  addCompositeUniqueIndex(
    tableName: string,
    columns: string[],
    indexName: string,
  ) {
    const columnList = columns.map((col) => this.wrap(col)).join(", ");
    return this.connector.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ${this.wrap(indexName)} ON ${this.wrap(tableName)} (${columnList})`,
    );
  }

  /**
   * SQLite has no advisory locks, and several processes can open one
   * database file. The lock is held in a file beside the database instead
   * (see `SqliteFileLocks`); an in-memory database is always granted it.
   * A connector without file locks (a test double) grants it as well.
   */
  async acquireAdvisoryLock(lockId: string, timeoutMs: number = 0): Promise<boolean> {
    const locks = this.connector as Partial<FileLockConnector>;
    if (typeof locks.acquireFileLock !== "function") return true;
    return locks.acquireFileLock(lockId, timeoutMs);
  }

  async releaseAdvisoryLock(lockId: string): Promise<void> {
    const locks = this.connector as Partial<FileLockConnector>;
    if (typeof locks.releaseFileLock === "function") await locks.releaseFileLock(lockId);
  }

  createSavepointSql(name: string): string {
    validateSavepointName(name);
    return `SAVEPOINT ${this.wrap(name)}`;
  }

  rollbackToSavepointSql(name: string): string {
    validateSavepointName(name);
    return `ROLLBACK TO SAVEPOINT ${this.wrap(name)}`;
  }

  releaseSavepointSql(name: string): string {
    validateSavepointName(name);
    return `RELEASE SAVEPOINT ${this.wrap(name)}`;
  }

  /**
   * Removes all data from the table.
   * SQLite does not support TRUNCATE, so DELETE FROM is used instead.
   */
  clear(tableName: string) {
    return this.connector.query(
      `DELETE FROM ${this.wrap(tableName)}`,
    );
  }

  /**
   * Returns the SQL fragment for pessimistic locking.
   * SQLite uses database-level locking and does not support row-level locks.
   * Locking is implemented via BEGIN EXCLUSIVE transactions.
   * FOR UPDATE is ignored by SQLite, but this method does not return an empty string for compatibility.
   */
  getForUpdateNoWait(): string {
    // SQLite does not support row-level locking, so return an empty string.
    this.logger.warn(
      "SQLite does not support FOR UPDATE — pessimistic locking is not applied",
    );
    return "";
  }

  supportsReturning(): boolean {
    return false;
  }

  supportsInsertReturning(): boolean {
    return this.capabilities.supportsReturning;
  }
}
