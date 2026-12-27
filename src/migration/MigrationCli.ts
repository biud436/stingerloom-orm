/* eslint-disable @typescript-eslint/no-explicit-any */
import { DatabaseClient } from "../DatabaseClient";
import { DatabaseClientOptions } from "../core/DatabaseClientOptions";
import { IDatabaseType } from "../dialects/mysql/MySqlConnector";
import { MySqlDriver } from "../dialects/mysql/MySqlDriver";
import { PostgresDriver } from "../dialects/postgres/PostgresDriver";
import { SqliteDriver } from "../dialects/sqlite/SqliteDriver";
import { ISqlDriver } from "../dialects/SqlDriver";
import type { CommonCapabilities } from "../dialects/DialectCapabilities";
import { Logger, resolveEntityGlobs } from "../utils";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import { Migration } from "./Migration";
import { MigrationListeners } from "./MigrationListeners";
import { MigrationResult, MigrationRunner, MigrationRunnerEvents } from "./MigrationRunner";
import { MySqlMigrationRunner } from "./MySqlMigrationRunner";
import { PostgresMigrationRunner } from "./PostgresMigrationRunner";
import { SqliteMigrationRunner } from "./SqliteMigrationRunner";
import { SchemaDiff, SchemaDiffResult } from "../core/generators/SchemaDiff";
import {
  describeGenerateGaps,
  describePrimaryKeyDifference,
} from "../core/generators/uncomparedSchemaChanges";
import { SchemaDiffMigrationGenerator } from "../core/generators/SchemaDiffMigrationGenerator";
import { SchemaDialect } from "../core/generators/SchemaGenerator";
import { createColumnDefinitionBuilder } from "../dialects/ColumnDefinitionBuilder";
import { EntityManager } from "../core/EntityManager";
import { RelationMetadataResolver } from "../core/RelationMetadataResolver";
import { validateRelationGraph } from "../core/RelationGraphValidator";

export type MigrationCommand =
  | "migrate:run"
  | "migrate:rollback"
  | "migrate:status"
  | "migrate:generate"
  | "migrate:check";

/**
 * Migration CLI entry point.
 * Accepts DatabaseClientOptions, connects, and runs the MigrationRunner.
 */
export interface MigrationGenerateOptions {
  /** Directory to output generated migration files. Default: "./migrations" */
  outputDir?: string;
  /** Optional migration name suffix for the generated file. */
  name?: string;
}

export class MigrationCli {
  private readonly logger = new Logger(MigrationCli.name);
  private runner?: MigrationRunner;
  private driver?: ISqlDriver;
  private generateOptions: MigrationGenerateOptions = {};
  private readonly listeners = new MigrationListeners(MigrationCli.name, this.logger);

  constructor(
    private readonly migrations: Migration[],
    private readonly options: DatabaseClientOptions,
  ) {}

  /**
   * Sets options for migrate:generate command.
   */
  setGenerateOptions(opts: MigrationGenerateOptions): this {
    this.generateOptions = opts;
    return this;
  }

  /**
   * Subscribes to an event of the runner that `connect()` creates. A listener
   * added before `connect()` is subscribed as well.
   *
   * `"error"` fires for each failure while `migrate:run` or
   * `migrate:rollback` runs, as {@link MigrationRunner.on} describes: an
   * `AdvisoryLockError` when another process holds the migration lock, a
   * migration that fails, a tracking table that cannot be read. `execute()`
   * still throws or returns the failed results as it would without a
   * listener. A listener that throws is logged as a warning.
   *
   * @example
   *   cli.on("error", ({ error, direction, migration }) => {
   *     if (error instanceof AdvisoryLockError) return; // another process is migrating
   *     alert(`${direction} ${migration ?? "run"} failed: ${error.message}`);
   *   });
   */
  on<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): this {
    this.listeners.on(event, listener);
    return this;
  }

  /**
   * Removes a listener added with `on()` or `once()`. Does nothing when it
   * was not added.
   */
  off<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): this {
    this.listeners.off(event, listener);
    return this;
  }

  /**
   * Subscribes to the next firing of an event only.
   */
  once<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): this {
    this.listeners.once(event, listener);
    return this;
  }

  /**
   * Connects to the database and initializes the MigrationRunner.
   */
  async connect(): Promise<void> {
    const client = DatabaseClient.getInstance();
    const connector = await client.connect(this.options);

    switch (client.type as IDatabaseType) {
      case "mariadb":
      case "mysql":
        this.driver = new MySqlDriver(connector, client.type!);
        break;
      case "postgres":
        this.driver = new PostgresDriver(
          connector,
          client.type!,
          this.options.schema,
        );
        break;
      case "sqlite":
        this.driver = new SqliteDriver(connector);
        break;
      default:
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_DATABASE,
          `Unsupported database type: "${this.options.type}". Supported types: mysql, mariadb, postgres, sqlite.`,
        );
    }

    const queryRunner = { query: (sql: string) => connector.query(sql) };

    switch (client.type as IDatabaseType) {
      case "mariadb":
      case "mysql":
        this.runner = new MySqlMigrationRunner(
          this.migrations,
          this.driver,
          queryRunner,
        );
        break;
      case "postgres":
        this.runner = new PostgresMigrationRunner(
          this.migrations,
          this.driver,
          queryRunner,
        );
        break;
      case "sqlite":
        this.runner = new SqliteMigrationRunner(
          this.migrations,
          this.driver,
          queryRunner,
        );
        break;
      default:
        // Should not reach here — driver switch above already throws
        throw new OrmError(
          OrmErrorCode.UNSUPPORTED_DATABASE,
          `Unsupported database type for migration runner: "${this.options.type}".`,
        );
    }

    this.runner.on("error", (event) => this.listeners.emitError(event));
  }

  /**
   * Closes the database connection.
   */
  async close(): Promise<void> {
    await DatabaseClient.getInstance().close();
  }

  /**
   * Executes a CLI command.
   */
  async execute(command: MigrationCommand): Promise<
    | MigrationResult[]
    | { executed: string[]; pending: string[] }
    | { filePath: string; sql: { up: string[]; down: string[] } }
    | {
        ok: boolean;
        applied: MigrationResult[];
        differences: string[];
        reverted: MigrationResult[];
        remainingTables: string[];
      }
  > {
    if (!this.runner) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before execute().");
    }

    switch (command) {
      case "migrate:run":
        return this.migrateRun();
      case "migrate:rollback":
        return this.migrateRollback();
      case "migrate:status":
        return this.migrateStatus();
      case "migrate:generate":
        return this.migrateGenerate();
      case "migrate:check":
        return this.migrateCheck();
      default:
        throw new OrmError(
          OrmErrorCode.INVALID_QUERY,
          `Unknown command: ${command}. Valid commands: migrate:run, migrate:rollback, migrate:status, migrate:generate, migrate:check.`,
        );
    }
  }

  /**
   * migrate:run — run all pending migrations.
   */
  async migrateRun(): Promise<MigrationResult[]> {
    if (!this.runner) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before migrateRun().");
    }

    this.logger.info("Running pending migrations...");
    const results = await this.runner.run();

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    if (results.length === 0) {
      this.logger.info("No pending migrations.");
    } else if (failed > 0) {
      // A failed migration is reported in the result array, not thrown — log it
      // at error level so it is visible in a CI log that only greps for errors.
      this.logger.error(
        `Migration incomplete: ${succeeded} succeeded, ${failed} failed.`,
      );
    } else {
      this.logger.info(
        `Migration complete: ${succeeded} succeeded, ${failed} failed.`,
      );
    }

    return results;
  }

  /**
   * migrate:rollback — roll back the last migration.
   */
  async migrateRollback(): Promise<MigrationResult[]> {
    if (!this.runner) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before migrateRollback().");
    }

    this.logger.info("Rolling back last migration...");
    const results = await this.runner.rollback(1);

    if (results.length === 0) {
      this.logger.info("No migrations to rollback.");
    } else {
      const result = results[0];
      if (result.success) {
        this.logger.info(`Rolled back: ${result.name}`);
      } else {
        this.logger.error(`Rollback failed: ${result.name} - ${result.error}`);
      }
    }

    return results;
  }

   /**
   * migrate:status — print executed and pending migration lists.
   */
  async migrateStatus(): Promise<{ executed: string[]; pending: string[] }> {
    if (!this.runner) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before migrateStatus().");
    }

    const status = await this.runner.status();

    this.logger.info(`Executed migrations (${status.executed.length}):`);
    for (const name of status.executed) {
      this.logger.info(`  [done] ${name}`);
    }

    this.logger.info(`Pending migrations (${status.pending.length}):`);
    for (const name of status.pending) {
      this.logger.info(`  [pending] ${name}`);
    }

    return status;
  }

  /**
   * migrate:generate — Compares entity definitions against the current DB schema
   * and auto-generates a migration file with the detected changes.
   */
  async migrateGenerate(): Promise<{ filePath: string; sql: { up: string[]; down: string[] } }> {
    if (!this.driver) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before migrateGenerate().");
    }

    const { entities, diff, dialect, capabilities, schema } = await this.diffAgainstEntities("migrate:generate");

    // What the diff does not compare on a table that already existed.
    const created = new Set<unknown>(
      Object.values(diff.addTableEntityMap ?? {}),
    );
    const existing = entities.filter((entity) => !created.has(entity));
    const reportGaps = () => {
      if (existing.length > 0) {
        this.logger.info(describeGenerateGaps(existing, dialect));
      }
    };

    if (!this.hasChanges(diff)) {
      this.logger.info("No schema changes detected. No migration generated.");
      reportGaps();
      return { filePath: "", sql: { up: [], down: [] } };
    }

    const generator = new SchemaDiffMigrationGenerator(
      capabilities,
      this.driver?.getVersion?.()?.raw,
      this.options.namingStrategy,
      schema,
    );
    const content = generator.generate(diff, dialect);
    const sqlPreview = generator.dryRun(diff, dialect);

    const outputDir = this.generateOptions.outputDir ?? "./migrations";
    const filePath = await generator.save(content, outputDir, this.generateOptions.name);

    this.logger.info(`Migration generated: ${filePath}`);
    this.logger.info(`  Up statements: ${sqlPreview.up.length}`);
    this.logger.info(`  Down statements: ${sqlPreview.down.length}`);
    reportGaps();

    return { filePath, sql: sqlPreview };
  }

  /**
   * migrate:check — replays every migration on an empty database, compares
   * the schema they build with the entity definitions, then reverts them all.
   *
   * Connect this CLI to a database kept for the check alone. One that holds
   * a table is refused, so the check never applies migrations to a database
   * in use. It passes (`ok`) when every migration applies, the schema needs
   * no change to match the entities, every migration reverts, and no table
   * is left. `differences` holds the statements migrate:generate would write
   * to close the gap.
   */
  async migrateCheck(): Promise<{
    ok: boolean;
    applied: MigrationResult[];
    differences: string[];
    reverted: MigrationResult[];
    remainingTables: string[];
  }> {
    if (!this.runner || !this.driver) {
      throw new OrmError(OrmErrorCode.NOT_CONNECTED, "Not connected. Call connect() before migrateCheck().");
    }

    const existing = await this.listTables();
    if (existing.length > 0) {
      const shown = existing.slice(0, 10).join(", ") + (existing.length > 10 ? ", ..." : "");
      throw new OrmError(
        OrmErrorCode.INVALID_CONFIG,
        `migrate:check needs an empty database, but "${this.options.database}" has ${existing.length} table(s): ${shown}.`,
        "Point it at a database kept for the check alone (--shadow-database <name>), and empty that database first.",
      );
    }

    this.logger.info(`Applying ${this.migrations.length} migration(s) to the empty database...`);
    const applied = await this.runner.runAll();
    const appliedOk = applied.every((result) => result.success);

    let differences: string[] = [];
    if (appliedOk) {
      const { diff, dialect, capabilities, schema } = await this.diffAgainstEntities("migrate:check");
      if (this.hasChanges(diff)) {
        const generator = new SchemaDiffMigrationGenerator(
          capabilities,
          this.driver.getVersion?.()?.raw,
          this.options.namingStrategy,
          schema,
        );
        differences = generator.dryRun(diff, dialect).up;
      }
    }

    const toRevert = applied.filter((result) => result.success).length;
    this.logger.info(`Reverting ${toRevert} migration(s)...`);
    const reverted = toRevert > 0 ? await this.runner.rollback(toRevert) : [];
    const revertedOk = reverted.length === toRevert && reverted.every((result) => result.success);

    const trackingTable = "__migrations";
    const remainingTables = (await this.listTables()).filter((name) => name !== trackingTable);
    if (remainingTables.length === 0) {
      await this.dropTable(trackingTable);
    }

    const ok = appliedOk && differences.length === 0 && revertedOk && remainingTables.length === 0;
    for (const result of [...applied, ...reverted].filter((r) => !r.success)) {
      this.logger.error(`Migration failed: ${result.name} (${result.direction}): ${result.error ?? "no error reported"}`);
    }
    if (differences.length > 0) {
      this.logger.error(
        `The schema the migrations build differs from the entities. migrate:generate would add:\n` +
          differences.map((statement) => `  ${statement}`).join("\n"),
      );
    }
    if (remainingTables.length > 0) {
      this.logger.error(
        `Tables left after reverting every migration: ${remainingTables.join(", ")}. A down() does not undo what its up() created.`,
      );
    }
    if (ok) {
      this.logger.info(`migrate:check passed: ${applied.length} migration(s) applied, matched the entities, and reverted.`);
    } else {
      this.logger.error("migrate:check failed.");
    }

    return { ok, applied, differences, reverted, remainingTables };
  }

  /** The base tables of the connected database (its current schema on PostgreSQL). */
  private async listTables(): Promise<string[]> {
    const query =
      this.dialect() === "postgres"
        ? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
        : this.dialect() === "mysql"
          ? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`
          : `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;
    const connection = await DatabaseClient.getInstance().getConnection();
    const result: any = await connection.query(query);
    const rows: any[] = Array.isArray(result) ? result : (result?.results ?? result?.rows ?? []);
    return rows.map((row) => String(row.name ?? row.NAME ?? row.TABLE_NAME)).sort();
  }

  private async dropTable(name: string): Promise<void> {
    const connection = await DatabaseClient.getInstance().getConnection();
    await connection.query(`DROP TABLE IF EXISTS ${this.driver!.escapeIdentifier(name)}`);
  }

  private dialect(): SchemaDialect {
    const dbType = this.options.type;
    return dbType === "mysql" || dbType === "mariadb" ? "mysql" : dbType === "sqlite" ? "sqlite" : "postgres";
  }

  /**
   * Compares the entity definitions with the schema of the connected
   * database, as migrate:generate writes it into a migration.
   */
  private async diffAgainstEntities(command: MigrationCommand): Promise<{
    entities: Array<new (...args: any[]) => any>;
    diff: SchemaDiffResult;
    dialect: SchemaDialect;
    capabilities: CommonCapabilities | undefined;
    schema: string | undefined;
  }> {
    // `entities` may hold glob pattern strings — the same shape the runtime
    // EntityManager accepts. They used to be cast straight to constructors, so
    // the diff walked a string as if it were an entity class and the command
    // died with an empty "Migration failed: " message.
    const configured = (this.options.entities ?? []) as (Function | string)[];
    if (configured.length === 0) {
      this.logger.warn(
        `No entities configured: ${command} diffs the \`entities\` list against the database, so an empty list can only report "no changes".`,
      );
    }
    const entities = (await resolveEntityGlobs(
      configured,
    )) as Array<new (...args: any[]) => any>;
    // Resolve table/column names through the same naming strategy the runtime
    // EntityManager applies. Without this, an app booted with
    // SnakeNamingStrategy would have snake_case columns in the DB while the
    // diff sees camelCase property names on the entities, generating spurious
    // DROP/ADD migrations.
    EntityManager.applyNamingStrategyToEntities(entities, this.options.namingStrategy);
    // The migration creates the foreign keys synchronize would, so it is
    // checked like a synchronize boot: a relation whose constraint would
    // reference part of a composite key fails here, not at migrate:run.
    if (entities.length > 0) {
      validateRelationGraph(entities, new RelationMetadataResolver(), undefined, {
        createsForeignKeys: true,
      });
    }
    const dialect = this.dialect();

    this.logger.info("Comparing entity definitions against database schema...");

    const queryRunner = {
      query: async (sqlStr: string | import("sql-template-tag").Sql) => {
        const client = DatabaseClient.getInstance();
        const conn = await client.getConnection();
        const result = await conn.query(sqlStr as any);
        return (result as any)?.results ?? result;
      },
    };

    // Declared types (and the RENAME form MySQL < 8 needs) come from the
    // connected server's capabilities, exactly like the runtime synchronize
    // path — a migration generated against MariaDB 10.7 must not propose the
    // CHAR(36) spelling MySQL would get.
    const capabilities = this.driver?.getCapabilities?.();
    const columnBuilder = createColumnDefinitionBuilder(
      dialect,
      this.options.schema,
      capabilities,
    );

    // PostgreSQL: the schema the connection's search_path names, where
    // synchronize creates unpinned tables. Without it the diff read `public`
    // and found the tables missing.
    const schema = dialect === "postgres" ? this.options.schema : undefined;
    const schemaDiff = new SchemaDiff();
    const diff = await schemaDiff.diff(entities, queryRunner, dialect, schema, {
      columnBuilder,
      detectJoinTables: true,
      detectIndexes: true,
      detectForeignKeys: true,
      detectDefaults: true,
      detectTableRebuilds: true,
      namingStrategy: this.options.namingStrategy,
    });

    for (const difference of diff.primaryKeyDifferences ?? []) {
      this.logger.warn(describePrimaryKeyDifference(difference));
    }

    return { entities, diff, dialect, capabilities, schema };
  }

  /**
   * Whether the diff carries anything a migration would do. Renames, enum
   * values, generated columns, join tables, and the indexes, foreign keys
   * and column defaults of existing tables live outside the add/drop/alter lists, and a
   * diff holding only one of them used to be reported as "no changes" —
   * while synchronize applied it.
   *
   * An enum value present only in the database is not a change: PostgreSQL
   * cannot drop it, so a migration could only repeat the warning comment on
   * every run.
   */
  private hasChanges(diff: SchemaDiffResult): boolean {
    return (
      diff.addTables.length > 0 ||
      diff.dropTables.length > 0 ||
      diff.addColumns.length > 0 ||
      diff.dropColumns.length > 0 ||
      diff.alterColumns.length > 0 ||
      (diff.renamedColumns?.length ?? 0) > 0 ||
      (diff.addComputedColumns?.length ?? 0) > 0 ||
      (diff.addJoinTables?.length ?? 0) > 0 ||
      (diff.addIndexes?.length ?? 0) > 0 ||
      (diff.dropIndexes?.length ?? 0) > 0 ||
      (diff.addForeignKeys?.length ?? 0) > 0 ||
      (diff.alterForeignKeys?.length ?? 0) > 0 ||
      (diff.dropForeignKeys?.length ?? 0) > 0 ||
      (diff.alterDefaults?.length ?? 0) > 0 ||
      (diff.enumChanges ?? []).some(
        (change) => change.isNew || change.addValues.length > 0,
      )
    );
  }
}
