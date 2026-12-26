/**
 * ORM error code enumeration.
 * Each error type has a unique code so errors can be identified programmatically.
 */
export enum OrmErrorCode {
  // Connection
  CONNECTION_FAILED = "ORM_CONNECTION_FAILED",
  NOT_CONNECTED = "ORM_NOT_CONNECTED",
  CONNECTION_LOST = "ORM_CONNECTION_LOST",
  UNSUPPORTED_DATABASE = "ORM_UNSUPPORTED_DATABASE",

  // Entity
  ENTITY_NOT_FOUND = "ORM_ENTITY_NOT_FOUND",
  ENTITY_METADATA_NOT_FOUND = "ORM_ENTITY_METADATA_NOT_FOUND",
  PRIMARY_KEY_NOT_FOUND = "ORM_PRIMARY_KEY_NOT_FOUND",

  // Query
  INVALID_QUERY = "ORM_INVALID_QUERY",
  DELETE_WITHOUT_CONDITIONS = "ORM_DELETE_WITHOUT_CONDITIONS",
  QUERY_TIMEOUT = "ORM_QUERY_TIMEOUT",

  // Transaction
  /**
   * @deprecated The ORM never reports this code: it belongs to the deprecated
   * {@link TransactionError}, which nothing throws. A rollback that fails is
   * {@link OrmErrorCode.TRANSACTION_ROLLBACK_FAILED}; a COMMIT that fails
   * rejects with its own error, or with
   * {@link OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN} when the connection is
   * lost while it runs.
   */
  TRANSACTION_FAILED = "ORM_TRANSACTION_FAILED",
  TRANSACTION_ROLLBACK_FAILED = "ORM_TRANSACTION_ROLLBACK_FAILED",
  /**
   * The connection was lost after COMMIT was sent and before its reply
   * arrived. The server may or may not have committed the transaction; the
   * driver error is `cause`.
   */
  TRANSACTION_OUTCOME_UNKNOWN = "ORM_TRANSACTION_OUTCOME_UNKNOWN",
  /**
   * The database rolled the transaction back after a statement in it failed,
   * and the transaction went on because that error was caught. Nothing it
   * wrote is stored, so it can run again. `cause` is the error of the
   * statement that failed.
   *
   * PostgreSQL reports it at COMMIT. On MySQL and MariaDB every statement
   * after a deadlock is refused with it, and so is COMMIT. `SET` still runs,
   * and so does raw SQL that leaves the transaction, such as `ROLLBACK`.
   */
  TRANSACTION_ROLLED_BACK = "ORM_TRANSACTION_ROLLED_BACK",

  // Locking
  ADVISORY_LOCK_FAILED = "ORM_ADVISORY_LOCK_FAILED",
  OPTIMISTIC_LOCK_FAILED = "ORM_OPTIMISTIC_LOCK_FAILED",

  // Migration
  /**
   * `rollback()` / `revertLast()` met a migration the tracking table records
   * but the runner was not given. Reported to the runner's `"error"`
   * listeners; the method returns a failed `MigrationResult`.
   */
  MIGRATION_NOT_FOUND = "ORM_MIGRATION_NOT_FOUND",

  // Validation
  /** A validation decorator rejected a value: always a `ValidationError`. */
  VALIDATION_FAILED = "ORM_VALIDATION_FAILED",

  // Savepoint
  INVALID_SAVEPOINT_NAME = "ORM_INVALID_SAVEPOINT_NAME",

  // Constraint violations
  UNIQUE_VIOLATION = "ORM_UNIQUE_VIOLATION",
  FK_VIOLATION = "ORM_FK_VIOLATION",

  // Unsupported operation
  UNSUPPORTED_OPERATION = "ORM_UNSUPPORTED_OPERATION",

  // Entity glob
  ENTITY_GLOB_NO_MATCH = "ORM_ENTITY_GLOB_NO_MATCH",
  ENTITY_GLOB_LOAD_FAILED = "ORM_ENTITY_GLOB_LOAD_FAILED",

  // Optional peer dependencies
  MISSING_DEPENDENCY = "ORM_MISSING_DEPENDENCY",

  // Plugin system
  PLUGIN_DEPENDENCY_MISSING = "ORM_PLUGIN_DEPENDENCY_MISSING",
  PLUGIN_CONFLICT = "ORM_PLUGIN_CONFLICT",
  BUFFER_NOT_INSTALLED = "ORM_BUFFER_NOT_INSTALLED",
  /** A write-buffer method was given an instance the buffer does not track. */
  BUFFER_NOT_TRACKED = "ORM_BUFFER_NOT_TRACKED",
  /**
   * The write buffer already tracks another instance for the same row, so
   * tracking this one would leave two objects that disagree about it.
   */
  BUFFER_IDENTITY_CONFLICT = "ORM_BUFFER_IDENTITY_CONFLICT",

  // Query Builder
  MISSING_REQUIRED_COLUMNS = "ORM_MISSING_REQUIRED_COLUMNS",
  MISSING_PLACEHOLDER = "ORM_MISSING_PLACEHOLDER",

  // Schema
  SCHEMA_ERROR = "ORM_SCHEMA_ERROR",
  SCHEMA_SYNC_FAILED = "ORM_SCHEMA_SYNC_FAILED",
  SCHEMA_SYNC_DESTRUCTIVE_CHANGE = "ORM_SCHEMA_SYNC_DESTRUCTIVE_CHANGE",

  /**
   * @deprecated An alias of {@link OrmErrorCode.VALIDATION_FAILED} with the
   * same value, so a check written against either name sees every
   * `ValidationError`. The schema checks that used to report
   * `"ORM_VALIDATION_ERROR"` report {@link OrmErrorCode.SCHEMA_ERROR}.
   */
  VALIDATION_ERROR = VALIDATION_FAILED,

  /**
   * @deprecated An alias of {@link OrmErrorCode.INVALID_QUERY} with the same
   * value, so a check written against either name sees every rejected query.
   * The errors that used to report `"ORM_QUERY_ERROR"` report `INVALID_QUERY`.
   */
  QUERY_ERROR = INVALID_QUERY,

  // Query
  /**
   * A `bigint` column (or an aggregate over one) holds a value outside the
   * JS safe-integer range (±2^53) while the read contract is `number`.
   * Set `bigintMode: "string" | "bigint"` on the column to read it losslessly.
   */
  BIGINT_PRECISION_LOSS = "ORM_BIGINT_PRECISION_LOSS",
  /**
   * A `decimal` column holds a value a JS number cannot represent digit for
   * digit while the read contract is `number`. Set `decimalMode: "string"`
   * on the column to read it exactly.
   */
  DECIMAL_PRECISION_LOSS = "ORM_DECIMAL_PRECISION_LOSS",

  // Configuration
  INVALID_CONFIG = "ORM_INVALID_CONFIG",

  // Multi-tenancy
  MISSING_TENANT_CONTEXT = "ORM_MISSING_TENANT_CONTEXT",
  TENANT_MISMATCH = "ORM_TENANT_MISMATCH",
  CROSS_TENANT_TRANSACTION = "ORM_CROSS_TENANT_TRANSACTION",
  TENANT_RESOLVER_MISSING = "ORM_TENANT_RESOLVER_MISSING",
}
