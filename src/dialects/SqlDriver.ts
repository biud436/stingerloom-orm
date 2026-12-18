/* eslint-disable @typescript-eslint/no-explicit-any */
import { ColumnType } from "../decorators/Column";
import type { ComputedColumnMetadata } from "../decorators/ComputedColumn";
import { ColumnMetadata } from "../scanner/ColumnScanner";
import { MysqlSchemaInterface } from "./mysql/BaseSchema";
import type { DriverQueryOptions } from "../types/DriverQueryOptions";
import type { Sql } from "../utils/sqlTag";
import type { DbVersion } from "./DbVersion";
import type { CommonCapabilities } from "./DialectCapabilities";
import type {
  ForeignKeyActions,
  ReferentialAction,
} from "../types/ReferentialAction";

/**
 * An inline FOREIGN KEY definition for `createTable()`.
 *
 * Used by dialects that cannot add FK constraints after table creation
 * (SQLite — `supportsAlterAddForeignKey: false`), where the constraint must
 * be part of the CREATE TABLE statement itself.
 */
export interface CreateTableForeignKey {
  /** FK column on the table being created. */
  columnName: string;
  /** Referenced (parent) table name. */
  referencedTable: string;
  /** Referenced column, usually the parent table's PK. */
  referencedColumn: string;
  /** Optional constraint name (`CONSTRAINT <name> FOREIGN KEY ...`). */
  constraintName?: string;
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  /**
   * Every column of a key over several columns, in order, with
   * `referencedColumns` holding the referenced column at each position.
   * `columnName` and `referencedColumn` are then the first of each.
   *
   * @internal Package-internal — not a public API.
   */
  columnNames?: readonly string[];
  /** @internal See {@link columnNames}. */
  referencedColumns?: readonly string[];
}

/**
 * One transaction on one connection, as {@link ISqlDriver.runInTransaction}
 * hands it to its work.
 *
 * @internal Package-internal — not a public API.
 */
export interface DriverSession {
  /** A driver of the same dialect whose statements run in the transaction. */
  readonly driver: ISqlDriver;
  /** Runs `sql` in the transaction and returns rows as a pool query does. */
  query(sql: string | Sql): Promise<any>;
}

export interface ISqlDriver<T = any> {
  /**
   * Runs `work` in one transaction on a connection checked out of this
   * driver's pool: BEGIN, then `work`, then COMMIT, or ROLLBACK when `work`
   * rejects. The connection goes back to the pool either way.
   *
   * @internal Package-internal — `MigrationRunner` applies a migration and
   * its tracking row through it. A driver without it has its migrations run
   * one statement at a time.
   */
  runInTransaction?<R>(work: (session: DriverSession) => Promise<R>): Promise<R>;

  /**
   * Checks if the specified table exists in the database.
   *
   * @param name - The name of the table to check.
   * @returns A promise that resolves to a result indicating the existence of the table.
   */
  hasTable(name: string): Promise<T>;

  executeRaw(sql: string): Promise<any>;

  /**
   * Escapes an identifier (table or column name) for this dialect: backticks
   * for MySQL/MariaDB, double quotes for PostgreSQL and SQLite, with the
   * quote character itself doubled inside the name.
   *
   * This is the identifier-quoting entry point for hand-written migrations,
   * which receive an `ISqlDriver` in their `MigrationContext` — it keeps a
   * migration portable across dialects and safe for reserved words such as
   * `user` or `order`. It does not qualify the name with a schema.
   *
   * @param name - The raw identifier.
   * @returns The quoted identifier.
   */
  escapeIdentifier(name: string): string;

  /**
   * Adds a primary key to the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to set as the primary key.
   * @returns A promise that resolves when the operation is complete.
   */
  addPrimaryKey(tableName: string, columnName: string): Promise<T>;

  /**
   * Adds an auto increment constraint to the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to set as auto increment.
   * @returns A promise that resolves when the operation is complete.
   */
  addAutoIncrement(tableName: string, columnName: string): Promise<T>;

  /**
   * Removes the primary key from the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @returns A promise that resolves when the operation is complete.
   */
  dropPrimaryKey(tableName: string): Promise<T>;

  /**
   * Adds a unique key to the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to set as unique.
   * @returns A promise that resolves when the operation is complete.
   */
  addUniqueKey(tableName: string, columnName: string): Promise<T>;

  /**
   * Removes the unique key from the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to remove the unique constraint from.
   * @returns A promise that resolves when the operation is complete.
   */
  dropUniqueKey(tableName: string, columnName: string): Promise<T>;

  /**
   * Adds a new column to the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the new column.
   * @param columnType - The data type of the new column.
   * @returns A promise that resolves when the operation is complete.
   */
  addColumn(
    tableName: string,
    columnName: string,
    columnType: string,
  ): Promise<T>;

  /**
   * Removes a column from the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to remove.
   * @returns A promise that resolves when the operation is complete.
   */
  dropColumn(tableName: string, columnName: string): Promise<T>;

  /**
   * Adds a foreign key constraint to the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to set as a foreign key.
   * @param foreignTableName - The name of the referenced table.
   * @param foreignColumnName - The name of the referenced column.
   * @param constraintName - Optional constraint name (e.g. from
   *   `NamingStrategy.foreignKeyName()`); when omitted the driver falls back
   *   to its hash-based `generateForeignKeyName()`.
   * @returns A promise that resolves when the operation is complete.
   */
  addForeignKey(
    tableName: string,
    columnName: string,
    foreignTableName: string,
    foreignColumnName: string,
    constraintName?: string,
    /**
     * Schema of the referenced table when it differs from this driver's own
     * (an entity pinned via `@Entity({ schema })`). PostgreSQL only; other
     * dialects ignore it.
     */
    foreignTableSchema?: string,
    /**
     * The relation's `onDelete` / `onUpdate`; each defaults to `NO ACTION`.
     * Passed only when the relation declares one, so a driver written before
     * this argument existed keeps working — its constraints just stay
     * `NO ACTION`.
     */
    actions?: ForeignKeyActions,
  ): Promise<T>;

  /**
   * Adds a foreign key constraint over several columns: `columnNames[i]`
   * references `foreignColumnNames[i]`. The other arguments are those of
   * {@link addForeignKey}.
   *
   * @internal Package-internal — synchronize adds a key over several
   * columns through it. Without it, synchronize reports that it could not
   * create the constraint.
   */
  addForeignKeyColumns?(
    tableName: string,
    columnNames: readonly string[],
    foreignTableName: string,
    foreignColumnNames: readonly string[],
    constraintName: string,
    foreignTableSchema?: string,
    actions?: ForeignKeyActions,
  ): Promise<T>;

  /**
   * Checks whether a foreign key constraint already exists on a table.
   */
  hasForeignKey(tableName: string, constraintName: string): Promise<boolean>;

  /**
   * Returns a driver view bound to another schema, sharing this driver's
   * connection. DDL helpers on the view (`hasTable`, `createTable`,
   * `addColumn`, `getIndexes`, …) resolve their table names in that schema.
   * Used by synchronize for entities pinned via `@Entity({ schema })`.
   * Optional: only dialects with a schema concept (PostgreSQL) provide it.
   */
  withSchema?(schema: string): ISqlDriver<T>;

  /**
   * Generates a name for a foreign key constraint based on the source and target tables and columns.
   *
   * @deprecated Removal target: 2.0, once every `addForeignKey` caller passes
   * an explicit `constraintName` from `NamingStrategy.foreignKeyName()`. Until
   * then this stays part of the interface contract — all three built-in
   * drivers implement it and call it as their fallback, so custom drivers must
   * keep providing it.
   *
   * @param sourceTable - The name of the source table.
   * @param targetTable - The name of the target table.
   * @param sourceColumn - The name of the source column.
   * @returns The generated foreign key name.
   */
  generateForeignKeyName(
    sourceTable: string,
    targetTable: string,
    sourceColumn: string,
  ): string;

  /**
   * Removes a foreign key constraint from the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to remove the foreign key constraint from.
   * @returns A promise that resolves when the operation is complete.
   */
  dropForeignKey(tableName: string, columnName: string): Promise<T>;

  /**
   * Adds an index to the specified column in the table.
   *
   * @param tableName - The name of the table to modify.
   * @param columnName - The name of the column to index.
   * @param indexName - The name of the index.
   * @returns A promise that resolves when the operation is complete.
   */
  addIndex(
    tableName: string,
    columnName: string,
    indexName: string,
  ): Promise<T>;

  /**
   * Checks if the specified index exists in the table.
   *
   * @param tableName - The name of the table to check.
   * @param indexName - The name of the index to check.
   * @returns A promise that resolves to a result indicating the existence of the index.
   */
  hasIndex(tableName: string, indexName: string): Promise<T>;

  /**
   * Removes an index from the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @param indexName - The name of the index to remove.
   * @returns A promise that resolves when the operation is complete.
   */
  dropIndex(tableName: string, indexName: string): Promise<T>;

  /**
   * Retrieves the schema information for the specified table.
   *
   * @param tableName - The name of the table to retrieve the schema for.
   * @returns A promise that resolves to an array of schema information.
   */
  getSchemas(tableName: string): Promise<MysqlSchemaInterface[]>;

  /**
   * Retrieves the indexes for the specified table.
   *
   * @param tableName - The name of the table to retrieve the indexes for.
   * @returns A promise that resolves to an array of index information.
   */
  getIndexes(tableName: string): Promise<MysqlSchemaInterface[]>;

  /**
   * Retrieves the foreign keys for the specified table.
   *
   * @param tableName - The name of the table to retrieve the foreign keys for.
   * @returns A promise that resolves to an array of foreign key information.
   */
  getForeignKeys(tableName: string): Promise<MysqlSchemaInterface[]>;

  /**
   * Retrieves the primary keys for the specified table.
   *
   * @param tableName - The name of the table to retrieve the primary keys for.
   * @returns A promise that resolves to an array of primary key information.
   */
  getPrimaryKeys(tableName: string): Promise<MysqlSchemaInterface[]>;

  /**
   * Creates a new table with the specified columns.
   *
   * @param tableName - The name of the new table.
   * @param columns - An array of column metadata for the new table.
   * @param foreignKeys - Optional inline FOREIGN KEY definitions. Only used by
   *   dialects that cannot add FKs after creation (`supportsAlterAddForeignKey`
   *   is false, i.e. SQLite); other dialects may ignore this and keep using
   *   ALTER TABLE ADD FOREIGN KEY in the schema-sync FK pass.
   * @param computedColumns - Optional `@ComputedColumn` metadata. Rendered as
   *   `GENERATED ALWAYS AS (...) STORED|VIRTUAL` definitions through the
   *   dialect's ColumnDefinitionBuilder — the same renderer the migration-time
   *   SchemaGenerator uses.
   * @returns A promise that resolves when the operation is complete.
   */
  createTable(
    tableName: string,
    columns: Omit<ColumnMetadata, "target" | "type">[],
    foreignKeys?: CreateTableForeignKey[],
    computedColumns?: ComputedColumnMetadata[],
  ): Promise<T>;

  /**
   * Infers the database column type from the TypeScript type.
   *
   * @param type - The TypeScript type to infer from.
   * @returns The inferred database column type.
   */
  getColumnType(type: any): string;

  /**
   * Converts a ColumnType to a database column type.
   *
   * @param type - The ColumnType to convert.
   * @returns The corresponding database column type.
   */
  castType(type: ColumnType): string;

  /**
   * Returns the SQL statement for pessimistic locking with no wait.
   *
   * @returns The SQL statement for pessimistic locking.
   */
  getForUpdateNoWait(): string;

  /**
   * Checks if the driver is for a MySQL family database.
   *
   * @returns True if the driver is for a MySQL family database, otherwise false.
   */
  isMySqlFamily(): boolean;

  /**
   * Returns the SQL statement to set a query execution timeout.
   *
   * @param ms - Timeout in milliseconds.
   * @returns The SQL SET statement for the specific dialect.
   */
  setQueryTimeout(ms: number): string;

  /**
   * Returns the SQL statement that puts the query timeout back to the value
   * the server would use had this session never set it: the timeout
   * configured on the server, database or role, or none.
   *
   * @internal Package-internal — a per-query timeout with no connection
   * default is undone through it. A driver without it gets
   * `setQueryTimeout(0)`, which turns any server-side timeout off.
   */
  resetQueryTimeout?(): string;

  /**
   * Checks if the driver supports EXPLAIN queries.
   *
   * @returns True if EXPLAIN is supported, otherwise false.
   */
  supportsExplain(): boolean;

  /**
   * Wraps a SELECT SQL string with the dialect-specific EXPLAIN prefix.
   *
   * @param selectSql - The SELECT SQL text to explain.
   * @returns The EXPLAIN SQL string.
   */
  buildExplainSql(selectSql: string): string;

  /**
   * Builds an upsert SQL string for the specific dialect.
   *
   * @param tableName - The raw (unescaped) table name. Escaped internally via wrap().
   * @param columns - The raw (unescaped) column names. Escaped internally via wrap().
   * @param conflictColumns - The raw (unescaped) conflict/key column names. Escaped internally via wrap().
   * @param updateColumns - The raw (unescaped) column names to update on conflict. Escaped internally via wrap().
   * @returns The dialect-specific upsert SQL template string.
   */
  buildUpsertSql(
    tableName: string,
    columns: string[],
    conflictColumns: string[],
    updateColumns: string[],
  ): string;

  /**
   * Adds a composite unique index to the specified table.
   *
   * @param tableName - The name of the table to modify.
   * @param columns - The column names to include in the unique index.
   * @param indexName - The name of the unique index.
   * @returns A promise that resolves when the operation is complete.
   */
  addCompositeUniqueIndex(
    tableName: string,
    columns: string[],
    indexName: string,
  ): Promise<T>;

  /**
   * Checks if the specified column exists in the table.
   *
   * @param tableName - The name of the table to check.
   * @param columnName - The name of the column to check.
   * @returns A promise that resolves to true if the column exists, false otherwise.
   */
  hasColumn(tableName: string, columnName: string): Promise<boolean>;

  /**
   * Acquires an advisory lock with the given lock ID.
   * Used to prevent concurrent migration execution across multiple instances.
   *
   * Server advisory locks belong to the session that took them: the built-in
   * drivers keep that connection out of the pool until `releaseAdvisoryLock()`
   * releases the lock on it.
   *
   * @param lockId - A string identifier for the lock.
   * @param timeoutMs - Optional timeout in milliseconds. 0 = try once without waiting.
   * @returns A promise that resolves to true if the lock was acquired, false otherwise.
   */
  acquireAdvisoryLock(lockId: string, timeoutMs?: number): Promise<boolean>;

  /**
   * Releases a previously acquired advisory lock.
   *
   * @param lockId - The string identifier of the lock to release.
   */
  releaseAdvisoryLock(lockId: string): Promise<void>;

  /**
   * Creates a savepoint within the current transaction.
   *
   * @param name - The savepoint name.
   * @returns The SQL string to create the savepoint.
   */
  createSavepointSql(name: string): string;

  /**
   * Rolls back to a previously created savepoint.
   *
   * @param name - The savepoint name.
   * @returns The SQL string to rollback to the savepoint.
   */
  rollbackToSavepointSql(name: string): string;

  /**
   * Releases a previously created savepoint.
   *
   * @param name - The savepoint name.
   * @returns The SQL string to release the savepoint.
   */
  releaseSavepointSql(name: string): string;

  /**
   * Removes all rows from the specified table with the dialect's own
   * statement, outside any transaction session and tenant scope:
   * PostgreSQL `TRUNCATE ... RESTART IDENTITY CASCADE` (which also empties
   * every table that references this one), MySQL `TRUNCATE` with foreign key
   * checks off, SQLite `DELETE FROM`. `EntityManager.clear()` does not call
   * it — it deletes the entity's rows with DELETE in the caller's
   * transaction.
   *
   * @param tableName - The name of the table to clear.
   * @returns A promise that resolves when the operation is complete.
   */
  clear(tableName: string): Promise<T>;

  /**
   * Whether the database supports the RETURNING clause on INSERT/UPDATE.
   * PostgreSQL supports it; MySQL and SQLite (via better-sqlite3) do not.
   */
  supportsReturning(): boolean;

  /**
   * Whether the database supports `INSERT ... RETURNING`.
   * PostgreSQL: always. SQLite: 3.35+. MariaDB: 10.5+. MySQL: never.
   * Defaults to `supportsReturning()` for drivers that don't distinguish.
   */
  supportsInsertReturning?(): boolean;

  /**
   * Whether `ON DUPLICATE KEY UPDATE` reads the proposed row through a row
   * alias (`INSERT … VALUES (…) AS new (…) ON DUPLICATE KEY UPDATE …`)
   * instead of the `VALUES(col)` function, deprecated since MySQL 8.0.20.
   *
   * MySQL 8.0.19+ only. MariaDB never adopted the alias, so it keeps
   * `VALUES()`. A driver that omits this method keeps `VALUES()` as well.
   */
  supportsInsertRowAlias?(): boolean;

  /**
   * Execute a query with driver-level options that control result format.
   * Used by the RawPipeline plugin to bypass ORM entity transformation.
   *
   * Optional — drivers that do not implement this will fall back to
   * the standard `executeRaw()` path.
   */
  queryWithOptions?(sql: Sql, options: DriverQueryOptions): Promise<any[]>;

  /**
   * Returns the detected database server version.
   * Returns DbVersion.UNKNOWN if version detection was not performed.
   */
  getVersion?(): DbVersion;

  /**
   * Returns the feature capabilities of the connected database version.
   * Used by DDL methods to branch on version-specific syntax.
   */
  getCapabilities?(): CommonCapabilities;
}
