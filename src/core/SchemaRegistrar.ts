/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType, ReflectManager, Logger } from "../utils";
import {
  ColumnMetadata,
  EntityScannerMetadata,
  EntityScanner,
} from "../scanner";
import { getScannerInstance } from "../scanner/ScannerContainer";
import { MetadataLayerRegistry } from "../scanner/MetadataScanner";
import { PostgresDriver } from "../dialects/postgres/PostgresDriver";
import { SchemaGenerator, SchemaDialect } from "./generators/SchemaGenerator";
import {
  describePrimaryKeyDifference,
  describeSynchronizeGaps,
} from "./generators/uncomparedSchemaChanges";
import { oneToOneUniqueKeys } from "./oneToOneUniqueKeys";
import {
  ForeignKeyActions,
  referentialActionClause,
} from "../types/ReferentialAction";
import {
  NamingStrategy,
  DefaultNamingStrategy,
} from "./generators/NamingStrategy";
import {
  tableCompositeIndexes,
  tableFullTextIndexes,
  tableJsonIndexes,
  tableSingleIndexes,
  tableUniqueIndexes,
} from "./generators/tableIndexes";
import { joinedRootColumns } from "./JoinedChildSource";
import { catalogName, fitGeneratedIndexName } from "./generators/catalogName";
import {
  ENTITY_TOKEN,
  MANY_TO_MANY_TOKEN,
  ManyToManyMetadata,
  COLUMN_TOKEN,
} from "../decorators";
import type { ManyToOneMetadata } from "../decorators/ManyToOne";
import type { OneToOneMetadata } from "../decorators/OneToOne";
import { relationJoinColumns } from "../decorators/RelationColumn";
import { dropColumnSql } from "./generators/columnDropIndexes";
import { joinColumnSource } from "./generators/RelatedPkTypeResolver";
import {
  collectTableColumns,
  collectTableComputedColumns,
  mergeComputedColumns,
  mergeTableColumns,
  tableOwnerEntity,
  withTableEnumValues,
} from "./generators/entityColumns";
import {
  collectTableForeignKeys,
  joinedKeyColumns,
  collectTableRelations,
} from "./generators/tableRelations";
import { EntityMetadataNotFoundError } from "../errors/EntityMetadataNotFoundError";
import { EntityNotFound } from "../dialects/EntityNotFound";
import type { CreateTableForeignKey, ISqlDriver } from "../dialects/SqlDriver";
import { createColumnDefinitionBuilder } from "../dialects/ColumnDefinitionBuilder";
import { assertColumnType, assertNumericOptions } from "../dialects/BaseColumnDefinitionBuilder";
import { InvalidQueryError } from "../errors/InvalidQueryError";
import { PrimaryKeyNotFoundError } from "../errors/PrimaryKeyNotFoundError";
import {
  RelationMetadataResolver,
  isCompositeJoin,
  joinColumnPairsIn,
  pairsInKeyOrder,
} from "./RelationMetadataResolver";
import { buildKeyColumnMap } from "./PropertyColumnMap";
import { EntityManagerInternals } from "./EntityManagerInternals";
import {
  SchemaDiff,
  ColumnChange,
  EnumChange,
  SchemaDiffResult,
  storedMySqlEnumValue,
  alterSequenceSql,
  withDeclaredSize,
} from "./generators/SchemaDiff";
import {
  addLinkedForeignKeySql,
  columnChangeSteps,
  dropLinkedForeignKeySql,
  type LinkedColumnChanges,
} from "./generators/linkedColumnChanges";
import { mySqlModifyDefinition } from "./generators/mySqlModifyColumn";
import { enumValueChange, mergeEnumValues, valueAfter } from "./generators/enumValueChange";
import { convertsUp, postgresTypeActions } from "./generators/postgresTypeChange";
import { InheritanceResolver } from "./InheritanceResolver";
import { isTpcPolymorphicRoot } from "./TpcUnionSource";
import { EntityMetadata } from "../decorators/Entity";
import {
  getTenantColumnMetadata,
  isNonTenantEntity,
} from "../decorators/TenantColumn";
import {
  hasInjectedTenantColumnHolder,
  isInjectedTenantColumn,
  markInjectedTenantColumn,
  releaseInjectedTenantColumn,
  retainInjectedTenantColumn,
  stripInjectedTenantColumn,
} from "./TenantColumnInjection";
import { escapeSqlLiteral } from "../utils/escapeSqlLiteral";
import { SynchronizePolicy } from "./DatabaseClientOptions";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import { addColumnDefaultClause, isExpressionDefault } from "../dialects/columnDefault";

/** What the enum passes of one boot share. */
interface EnumSyncRun {
  /** Values by enum type name; see `SchemaRegistrar.sharedEnumValues()`. */
  sharedValues: Map<string, string[]>;
  /**
   * What was logged about enum types so far, as `type.value` or as a whole
   * warning: a type that a new and an existing table share comes up for both.
   */
  logged: Set<string>;
}

/** Whether two foreign keys of one table are on the same columns and reference the same table. */
function sameForeignKey(a: CreateTableForeignKey, b: CreateTableForeignKey): boolean {
  const columns = (fk: CreateTableForeignKey) => (fk.columnNames ?? [fk.columnName]).join("\0");
  return columns(a) === columns(b) && a.referencedTable === b.referencedTable;
}

/**
 * A schema change that `synchronize: "safe"` detected but declined to apply.
 */
interface SkippedSafeChange {
  /** Change class, used for the summary breakdown (e.g. "DROP COLUMN"). */
  kind: string;
  /** Human-readable target, e.g. `user.email`. */
  target: string;
  /** The statement that a full sync would have executed. */
  ddl: string;
}

/**
 * DDL / schema synchronization handler that runs once at application start.
 * It is not involved in runtime CRUD.
 */
export class SchemaRegistrar {
  private readonly namingStrategy: NamingStrategy;
  private readonly logger = new Logger(SchemaRegistrar.name);
  /** `table.property` of each @JsonIndex MySQL was warned about this boot. */
  private readonly warnedJsonIndexes = new Set<string>();
  private readonly inheritanceResolver = new InheritanceResolver();

  /**
   * Adds the tenant column to an entity that does not declare one, or strips a
   * stale one when this connection does not use the strategy.
   */
  private injectTenantColumn(
    TargetEntity: ClazzType<any>,
    metadata: EntityScannerMetadata,
  ): void {
    // Auto-inject tenant column when the "tenant_column" strategy is active.
    // Skip:
    //   - entities marked @NonTenantEntity (inherently global tables)
    //   - entities that already declared @TenantColumn (user-owned property)
    //   - columns already named the same as the tenant column (defensive)
    // Children of every inheritance strategy carry it in their metadata so
    // the write path stages the tenant value: a SINGLE_TABLE child writes it
    // to the shared table, a JOINED child routes it to the root INSERT (its
    // own DDL keeps own columns + PK only), a TABLE_PER_CLASS child owns a
    // physical copy.
    const tenantColumnConfig = this.ctx.getTenantColumnConfig();
    if (!tenantColumnConfig) {
      // A column injected by a connection that is gone (never shut down)
      // must not reach this connection's DDL or INSERTs.
      if (!hasInjectedTenantColumnHolder(TargetEntity)) {
        stripInjectedTenantColumn(TargetEntity, metadata.columns);
      }
    } else if (
      !isNonTenantEntity(TargetEntity) &&
      !getTenantColumnMetadata(TargetEntity)
    ) {
      const tenantColName = tenantColumnConfig.name;
      const makeColumn = (target: unknown) =>
        markInjectedTenantColumn({
          target,
          name: tenantColName,
          propertyKey: tenantColName,
          options: {
            type: tenantColumnConfig.type,
            length: tenantColumnConfig.length,
            nullable: false,
          },
        } as any);
      const existing = metadata.columns.find(
        (col: any) =>
          col.name === tenantColName || col.propertyKey === tenantColName,
      );
      if (!existing) {
        metadata.columns.push(makeColumn(TargetEntity));
        // Also append to the class metadata so downstream readers
        // (EntityManager INSERT path, SchemaDiff) see the column. Own
        // metadata only: a child must not write into its parent's array.
        const proto = TargetEntity.prototype;
        const reflectCols = Reflect.hasOwnMetadata(COLUMN_TOKEN, proto)
          ? (Reflect.getOwnMetadata(COLUMN_TOKEN, proto) as ColumnMetadata[])
          : [...((Reflect.getMetadata(COLUMN_TOKEN, proto) ?? []) as ColumnMetadata[])];
        const reflectHas = reflectCols.some(
          (c: any) =>
            c.name === tenantColName || c.propertyKey === tenantColName,
        );
        if (!reflectHas) reflectCols.push(makeColumn(proto));
        Reflect.defineMetadata(COLUMN_TOKEN, reflectCols, proto);
        // Both appends edit metadata in place, outside the layers.
        MetadataLayerRegistry.getInstance().noteMetadataChanged();
      }
      if (!existing || isInjectedTenantColumn(existing)) {
        if (!this.injectedTenantEntities.has(TargetEntity)) {
          this.injectedTenantEntities.add(TargetEntity);
          retainInjectedTenantColumn(TargetEntity);
        }
      }
    }
  }

  /** TABLE_PER_CLASS roots already warned about an auto-increment key. */
  private readonly tpcAutoIncrementWarned = new Set<ClazzType<any>>();

  /**
   * Once per root: a TABLE_PER_CLASS root with subclasses whose primary key
   * is auto-increment. Each concrete table numbers its own rows, so two
   * subtypes can hold the same key and a lookup by key on the root is
   * ambiguous. The ORM does not change the key; it only says so at boot.
   */
  private warnIfTpcAutoIncrementKey(
    TargetEntity: ClazzType<any>,
    metadata: EntityScannerMetadata,
  ): void {
    if (this.tpcAutoIncrementWarned.has(TargetEntity)) return;
    if (!isTpcPolymorphicRoot(this.inheritanceResolver, TargetEntity)) return;
    const pk = metadata.columns.find(
      (column: ColumnMetadata) =>
        column.options?.primary && column.options?.autoIncrement === true,
    );
    if (!pk) return;
    this.tpcAutoIncrementWarned.add(TargetEntity);
    this.logger.warn(
      `[Inheritance] TABLE_PER_CLASS root "${TargetEntity.name}" uses an auto-increment primary key ` +
        `("${String(pk.propertyKey ?? pk.name)}"). Each concrete table generates its own keys, so two ` +
        `subtypes can share a key and findOne(${TargetEntity.name}) by key returns the first match. ` +
        `Use @PrimaryGeneratedColumn("uuid") or ("uuid-v7") for keys that are unique across the hierarchy.`,
    );
  }

  /** Entities whose injected tenant column this connection holds. */
  private readonly injectedTenantEntities = new Set<ClazzType<any>>();

  /**
   * Gives back the tenant columns this connection injected. The column leaves
   * the shared class metadata once no live connection holds it, so a later
   * connection without the "tenant_column" strategy does not inherit it.
   */
  releaseInjectedTenantColumns(): void {
    for (const entity of this.injectedTenantEntities) {
      releaseInjectedTenantColumn(
        entity,
        this.resolver.resolveEntityMetadata(entity)?.columns,
      );
    }
    this.injectedTenantEntities.clear();
  }

  /**
   * Schema-bound driver views (`ISqlDriver.withSchema()`) for entities pinned
   * via `@Entity({ schema })`, cached per schema for the lifetime of the
   * connection's driver. `schemaDriverBase` detects a reconnect (new base
   * driver) so stale views are never reused.
   */
  private schemaDriverBase: ISqlDriver | undefined;
  private readonly schemaDrivers = new Map<string, ISqlDriver>();

  /**
   * Active policy for the in-flight registerEntities() call.
   * Set at the top of registerEntities() and consulted by the helper DDL
   * paths (registerForeignKeys / registerIndex / registerUniqueIndexes /
   * registerFullTextIndexes / registerManyToManyJoinTables) so they all
   * honor continueOnError and logDDL without explicit threading.
   */
  private activePolicy: SynchronizePolicy = {
    mode: false,
    continueOnError: true,
    failOnDestructiveChange: false,
    logDDL: false,
  };

  constructor(
    private readonly resolver: RelationMetadataResolver,
    private readonly ctx: EntityManagerInternals,
    namingStrategy?: NamingStrategy,
  ) {
    this.namingStrategy = namingStrategy ?? new DefaultNamingStrategy();
  }

  /**
   * Reads the normalized synchronize policy from the EntityManager.
   * Falls back to bare `getSynchronize()` if the host predates the policy
   * surface — keeps third-party EM impls working.
   */
  private resolveSyncPolicy(): SynchronizePolicy {
    const ctx = this.ctx as EntityManagerInternals & {
      getSynchronizePolicy?: () => SynchronizePolicy;
    };
    if (typeof ctx.getSynchronizePolicy === "function") {
      return ctx.getSynchronizePolicy();
    }
    const mode = ctx.getSynchronize() ?? false;
    return {
      mode: mode as SynchronizePolicy["mode"],
      continueOnError: true,
      failOnDestructiveChange: false,
      logDDL: false,
    };
  }

  /**
   * Single funnel for DDL-execution failures. Honors `policy.continueOnError`:
   *   - `true`  (default): logs a warning and continues — matches legacy.
   *   - `false`: rethrows as an OrmError so registerEntities() aborts boot.
   */
  private handleDdlError(
    err: unknown,
    context: string,
    policy: SynchronizePolicy,
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (policy.continueOnError) {
      this.logger.warn(`[sync] ${context}: ${msg}`);
      return;
    }
    throw new OrmError(
      OrmErrorCode.SCHEMA_SYNC_FAILED,
      `[sync] ${context}: ${msg}`,
      "synchronize.continueOnError is false — fix the failing DDL or re-enable continueOnError to downgrade DDL failures to warnings.",
      { cause: err },
    );
  }

  /**
   * Throws an OrmError when a destructive operation is requested while
   * `policy.failOnDestructiveChange` is set. The thrown error names the
   * specific operation so operators can decide whether to override.
   */
  private assertDestructiveAllowed(
    op:
      | "DROP COLUMN"
      | "DROP TABLE"
      | "ALTER COLUMN (narrowing)"
      | "RENAME COLUMN",
    target: string,
    policy: SynchronizePolicy,
  ): void {
    if (!policy.failOnDestructiveChange) return;
    throw new OrmError(
      OrmErrorCode.SCHEMA_SYNC_DESTRUCTIVE_CHANGE,
      `[sync] Refusing destructive ${op} on ${target} — synchronize.failOnDestructiveChange is true.`,
      `Set synchronize.failOnDestructiveChange to false to allow ${op}, or write an explicit migration for this change.`,
    );
  }

  /**
   * Best-effort narrowing detector for ALTER COLUMN TYPE.
   * Returns true when the destination type is strictly smaller / lossy than
   * the current type. Conservative on purpose — only flags well-known cases
   * (text-family → numeric, larger varchar → smaller varchar, etc.).
   */
  private isNarrowingAlter(col: ColumnChange): boolean {
    // Tightening a column to NOT NULL is destructive: it fails outright when any
    // existing row holds NULL. Gate it behind failOnDestructiveChange like the
    // other narrowing cases.
    if (col.currentNullable === true && col.nullable === false) {
      return true;
    }

    // A MySQL ENUM that loses a value: rows holding it make the MODIFY fail
    // in strict SQL mode, and are set to the empty string without it.
    if (col.currentEnumValues && col.enumValues) {
      const kept = new Set(col.enumValues.map(storedMySqlEnumValue));
      if (col.currentEnumValues.some((value) => !kept.has(value))) return true;
    }

    // PostgreSQL: a conversion that a value may not fit, such as text to a
    // uuid. Every boolean is an integer.
    if (
      this.ctx.isPostgres() &&
      convertsUp(col) &&
      !/^bool/i.test(col.currentType ?? "")
    ) {
      return true;
    }

    const cur = (col.currentType ?? "").toUpperCase();
    const next = (col.columnType ?? "").toUpperCase();
    if (!cur || !next) return false;

    const isTextLike = (t: string) =>
      /^(VARCHAR|TEXT|CHAR|LONGTEXT|MEDIUMTEXT|TINYTEXT|ENUM|JSON|JSONB|UUID)/.test(
        t,
      );
    const isNumeric = (t: string) =>
      /^(INT|BIGINT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL|SMALLINT|TINYINT|SERIAL|INTEGER|MEDIUMINT|BOOL|BOOLEAN)/.test(
        t,
      );
    const isDateLike = (t: string) =>
      /^(DATE|TIME|TIMESTAMP|DATETIME)/.test(t);

    if (isTextLike(cur) && isNumeric(next)) return true;
    // An exact decimal becomes a binary float: values wider than a double's
    // 15–17 significant digits are rounded, and none stay exact.
    if (/^(DECIMAL|NUMERIC)/.test(cur) && /^(DOUBLE|FLOAT|REAL)/.test(next)) return true;
    if (isDateLike(cur) && isNumeric(next)) return true;
    if (isTextLike(cur) && isDateLike(next)) return true;

    // varchar(255) → varchar(64): the actual length is captured separately on
    // the ColumnChange. Only flag a true shrink — equal/grow are safe.
    if (
      typeof col.expectedLength === "number" &&
      typeof col.actualLength === "number" &&
      col.expectedLength < col.actualLength
    ) {
      return true;
    }
    return false;
  }

  async registerEntities() {
    const entityScanner = getScannerInstance(EntityScanner);
    const entities = entityScanner.makeEntities();

    let entity: IteratorResult<EntityScannerMetadata>;

    const policy = this.resolveSyncPolicy();
    this.activePolicy = policy;
    const syncOption = policy.mode;
    const synchronize = syncOption !== false;
    const isDryRun = syncOption === "dry-run";
    const isSafe = syncOption === "safe";

    if (
      syncOption === true &&
      process.env.NODE_ENV === "production" &&
      process.env.STINGERLOOM_ALLOW_SYNC_IN_PROD !== "true"
    ) {
      this.logger.warn(
        "synchronize: true is enabled with NODE_ENV=production. " +
          "This will run destructive DDL (ADD/ALTER/DROP/RENAME) against the live database and can cause DATA LOSS. " +
          "Use synchronize: \"safe\" or \"dry-run\" in production, or set synchronize: false and manage schema via migrations. " +
          "Set STINGERLOOM_ALLOW_SYNC_IN_PROD=true to silence this warning.",
      );
    }

    // PostgreSQL: automatically create the schema if it does not exist.
    if (
      synchronize &&
      !isDryRun &&
      this.ctx.isPostgres() &&
      this.ctx.getDriver()
    ) {
      const pgDriver = this.ctx.getDriver() as PostgresDriver;
      const hasSchema = await pgDriver.hasSchema();
      if (!hasSchema || hasSchema.length === 0) {
        await pgDriver.createSchema();
        await pgDriver.setSearchPath();
      }
    }

    // Enum types are shared across entities (@Column({ enumName }) may name the
    // same type twice), so each one is inspected at most once per run.
    const syncedEnumTypes = new Set<string>();
    const enumRun: EnumSyncRun = {
      sharedValues:
        synchronize && this.ctx.isPostgres()
          ? this.sharedEnumValues(entityScanner.makeEntities())
          : new Map(),
      logged: new Set(),
    };

    // Schemas that entities are pinned to (`@Entity({ schema })`), created
    // on first sight so the pinned CREATE TABLE has somewhere to land.
    const ensuredSchemas = new Set<string>();

    // A table that several entities are mapped to is created with the columns
    // of all of them, and compared as one table.
    const entitiesByTable = synchronize
      ? this.entitiesByTable(entityScanner.makeEntities())
      : new Map<string, ClazzType<any>[]>();

    // Every entity this run registers, STI children included — they declare
    // columns on the shared table without being in `entityList`.
    const registeredEntities: ClazzType<any>[] = [];

    // Pass 1: create every table first (the referenced tables must exist before FKs are created).
    const entityList: Array<{
      TargetEntity: ClazzType<any>;
      tableName: string;
      metadata: EntityScannerMetadata;
      tableExisted: boolean;
    }> = [];

    // SINGLE_TABLE children create no table of their own, so they are left
    // out of `entityList` — but the indexes they declare still belong on the
    // shared table, under the name their metadata resolves to (the root's),
    // and the join tables of their relations are created like any other.
    const stiChildren: Array<{
      TargetEntity: ClazzType<any>;
      tableName: string;
    }> = [];

    while ((entity = entities.next())) {
      if (entity.done) {
        break;
      }

      const metadata = entity.value as EntityScannerMetadata;
      const TargetEntity = metadata.target as ClazzType<any>;

      // Multi-DB: skip entities that do not belong to this EntityManager
      const scopedEntities = this.ctx.getEntities();
      if (scopedEntities.length > 0 && !scopedEntities.includes(TargetEntity)) {
        continue;
      }

      let tableName = metadata.name;
      if (!tableName) {
        tableName = this.ctx.getNameStrategy(TargetEntity);
      }

      if (!ReflectManager.isEntity(TargetEntity)) {
        throw new EntityMetadataNotFoundError(tableName ?? "Unknown");
      }
      registeredEntities.push(TargetEntity);
      if (synchronize) {
        this.assertRelationActions(TargetEntity);
        this.assertColumnTypes(TargetEntity);
      }

      // STI: child entities do not create their own table (they share the
      // parent's table) — and they do not pin it either: the root records
      // the pin for the shared table, so a child's metadata can never
      // redirect it.
      if (this.inheritanceResolver.isChildEntity(TargetEntity)) {
        const strategy = this.inheritanceResolver.getStrategy(TargetEntity);
        if (strategy === "SINGLE_TABLE") {
          // No table of its own, but its INSERT stages the tenant value.
          this.injectTenantColumn(TargetEntity, metadata);
          const rootSchema = this.resolvePinnedSchema(tableOwnerEntity(TargetEntity));
          if (rootSchema) this.pinJoinTables(TargetEntity, rootSchema);
          stiChildren.push({ TargetEntity, tableName });
          continue;
        }
      }

      // `@Entity({ schema })` / `@NonTenantEntity()` under a schema-based
      // strategy: record the pin before any DDL or query names this table,
      // so wrapTable() emits `"schema"."table"` from here on. The owning
      // side's ManyToMany join tables follow it: pass 3 (which creates them)
      // only runs when synchronize is on, but runtime relation loading names
      // them under every mode.
      const pinnedSchema = this.resolvePinnedSchema(TargetEntity);
      if (pinnedSchema) {
        this.pinTable(tableName, pinnedSchema);
        this.pinJoinTables(TargetEntity, pinnedSchema);
      }

      // TPT: child tables only include their own columns + PK in DDL (inherited columns live on the parent).
      // Note: do not mutate the original metadata.columns — EntityManager needs the full column list.
      let tptDdlColumns: any[] | undefined;
      if (this.inheritanceResolver.isChildEntity(TargetEntity)) {
        const strategy = this.inheritanceResolver.getStrategy(TargetEntity);
        if (strategy === "JOINED") {
          const ownCols = this.inheritanceResolver.getOwnColumns(TargetEntity);
          const ownColNames = new Set(
            ownCols.map((c: any) => c.propertyKey ?? c.name),
          );
          const root = this.inheritanceResolver.getRoot(TargetEntity);
          const rootColumns = root ? joinedRootColumns(this.resolver, root) : new Set<string>();
          tptDdlColumns = metadata.columns.filter(
            (c: any) =>
              c.options?.primary || (ownColNames.has(c.propertyKey ?? c.name) && !rootColumns.has(c.name)),
          );
        }
      }

      // Inheritance root: add the discriminator column + merge STI child columns
      if (this.inheritanceResolver.isRootEntity(TargetEntity)) {
        const strategy = this.inheritanceResolver.getStrategy(TargetEntity);
        this.warnIfTpcAutoIncrementKey(TargetEntity, metadata);
        const entityMeta = Reflect.getMetadata(ENTITY_TOKEN, TargetEntity) as EntityMetadata | undefined;
        if (entityMeta) {
          // STI/TPT: add the discriminator column (on the root table)
          if (strategy === "SINGLE_TABLE" || strategy === "JOINED") {
            const discCol = entityMeta.discriminatorColumn;
            if (discCol) {
              const alreadyHas = metadata.columns.some(
                (col: any) => col.name === discCol.name,
              );
              if (!alreadyHas) {
                metadata.columns.push({
                  name: discCol.name,
                  // The @DiscriminatorColumn name is an explicit DB name;
                  // without this flag the NamingStrategy pass of a later
                  // register() (this push mutates shared metadata) would
                  // rewrite it via columnName(undefined).
                  nameExplicit: true,
                  options: {
                    type: discCol.type,
                    length: discCol.length,
                    nullable: false,
                  },
                } as any);
              }
            }
          }

          // STI only: merge each child entity's unique columns (forcing them nullable)
          if (strategy === "SINGLE_TABLE") {
            const childEntities = entityMeta.childEntities ?? [];
            const existingColNames = new Set(
              metadata.columns.map((col: any) => col.name ?? col.propertyKey),
            );
            for (const ChildEntity of childEntities) {
              const ownCols = this.inheritanceResolver.getOwnColumns(ChildEntity);
              for (const col of ownCols) {
                const colName = col.name ?? col.propertyKey;
                // The tenant column is injected per entity, NOT NULL on the
                // root: a child registered first must not lend it as one of
                // its own (nullable) columns.
                if (isInjectedTenantColumn(col)) continue;
                if (colName && !existingColNames.has(colName)) {
                  const mergedCol = { ...col };
                  if (mergedCol.options) {
                    mergedCol.options = { ...mergedCol.options, nullable: true };
                  } else {
                    (mergedCol as any).options = { nullable: true };
                  }
                  metadata.columns.push(mergedCol as any);
                  existingColNames.add(colName!);
                }
              }
            }
          }
        }
      }

      this.injectTenantColumn(TargetEntity, metadata);

      // PK validation: every entity must have at least one primary key column
      const hasPrimaryKey = metadata.columns.some(
        (col: any) => col.options?.primary,
      );
      if (!hasPrimaryKey) {
        throw new PrimaryKeyNotFoundError(tableName ?? "Unknown");
      }

      let tableExisted = false;
      // DDL for a pinned entity runs through a driver view bound to its
      // schema, so hasTable / createTable resolve there, not in the default.
      const driver = this.driverForEntity(TargetEntity);
      if (synchronize) {
        if (
          pinnedSchema &&
          !isDryRun &&
          !ensuredSchemas.has(pinnedSchema)
        ) {
          ensuredSchemas.add(pinnedSchema);
          await this.ensurePinnedSchema(pinnedSchema, policy);
        }
        const hasTable = await driver?.hasTable(tableName);
        tableExisted = !!(hasTable && hasTable.length > 0);
        // PostgreSQL: an enum column is a reference to a named type, so that
        // type has to exist before any statement naming it runs. The types of
        // an existing table are part of its diff (applyEnumChange).
        const dialect = this.ctx.getDialect();
        const mapped = entitiesByTable.get(this.tableKey(TargetEntity, tableName)) ?? [TargetEntity];
        /** `columns` of this entity with those the table's other entities declare. */
        const withOthers = <T>(columns: T[]): T[] =>
          mergeTableColumns(mapped, dialect, (one) =>
            one === TargetEntity ? (columns as any) : collectTableColumns(one, dialect),
          ) as T[];
        await this.syncEnumTypes(
          withOthers(metadata.columns),
          tableName,
          policy,
          syncedEnumTypes,
          { ...enumRun, tableExisted },
        );
        if (!tableExisted) {
          if (isDryRun) {
            this.logger.info(`[dry-run] Would CREATE TABLE ${tableName}`);
          } else {
            this.logDdl(`[sync] CREATE TABLE ${tableName}`, policy);
            try {
              let createColumns = tptDdlColumns ?? withTableEnumValues(
                TargetEntity,
                metadata.columns,
                this.ctx.isMySqlFamily() ? "mysql" : undefined,
              );
              let inlineFks: CreateTableForeignKey[] | undefined;
              // Join columns are always part of CREATE TABLE. Adding them
              // afterwards with ALTER (registerJoinColumns()) can only ever emit
              // a nullable column, so a `@RelationColumn({ nullable: false })`
              // silently became NULL-able on every dialect that supports
              // ALTER ADD FOREIGN KEY.
              const collected = this.collectInlineForeignKeys(
                TargetEntity,
                tableName,
                createColumns,
              );
              if (collected.extraColumns.length > 0) {
                createColumns = [...createColumns, ...collected.extraColumns];
              }
              // SQLite cannot ALTER TABLE ADD FOREIGN KEY, so the constraints
              // themselves also have to be part of the CREATE TABLE statement.
              if (!this.driverSupportsAlterAddFk()) {
                inlineFks = collected.foreignKeys;
              }
              if (inlineFks && mapped.length > 1) {
                inlineFks = mapped
                  .flatMap((one) =>
                    one === TargetEntity
                      ? collected.foreignKeys
                      : this.collectInlineForeignKeys(one, tableName, collectTableColumns(one, dialect))
                          .foreignKeys,
                  )
                  .filter((fk, i, all) => all.findIndex((other) => sameForeignKey(other, fk)) === i);
              }
              createColumns = withOthers(createColumns);
              // @ComputedColumn metadata lives outside metadata.columns —
              // pass it explicitly so the generated columns are part of the
              // CREATE TABLE statement. An inheritance table takes the
              // generated columns its own columns hold: a SINGLE_TABLE root
              // its children's too, a JOINED child only its own.
              const computedColumns = mergeComputedColumns(mapped);
              await driver?.createTable(
                tableName,
                createColumns,
                inlineFks,
                computedColumns,
              );
            } catch (err) {
              this.handleDdlError(
                err,
                `Failed to create table ${tableName}`,
                policy,
              );
            }
          }
        }
      }

      entityList.push({ TargetEntity, tableName, metadata, tableExisted });
    }

    // Pass 1.5: run SchemaDiff against already-existing tables to apply column changes.
    if (synchronize) {
      // Of a table created for the first of its entities, that one is
      // compared too: its columns are not left over for the others.
      const keyOf = (e: (typeof entityList)[number]) => this.tableKey(e.TargetEntity, e.tableName);
      const existingTables = new Set(entityList.filter((e) => e.tableExisted).map(keyOf));
      const existingEntities = [...existingTables].flatMap((key) =>
        entitiesByTable
          .get(key)!
          .flatMap((entity) => entityList.filter((e) => e.TargetEntity === entity)),
      );
      if (existingEntities.length > 0) {
        const existing = existingEntities.map((e) => e.TargetEntity);
        // Compared as part of the root's table; the join tables of their
        // relations are compared too.
        const children = stiChildren
          .map((child) => child.TargetEntity)
          .filter((child) => existing.includes(tableOwnerEntity(child)));
        await this.syncExistingTables(
          [...existing, ...children],
          entityList,
          entitiesByTable,
          policy,
          enumRun,
        );
      }
    }

    // The entities of one table in the order of `entities`, so that of an
    // index or a key that two of them declare the first one's is created.
    const byTable = new Map<string, typeof entityList>();
    for (const e of entityList) {
      const key = this.tableKey(e.TargetEntity, e.tableName);
      const mapped = entitiesByTable.get(key) ?? [];
      const entries = [...(byTable.get(key) ?? []), e];
      byTable.set(
        key,
        entries.sort((a, b) => mapped.indexOf(a.TargetEntity) - mapped.indexOf(b.TargetEntity)),
      );
    }
    const inOrder = [...byTable.values()].flat();

    // Pass 2: after every table is created, register the indexes, then the FKs.
    // A FK may reference a column that only a unique index makes a key, on its
    // own table or on one that comes later.
    if (synchronize && !isDryRun) {
      for (const { TargetEntity, tableName } of inOrder) {
        await this.registerJoinColumns(TargetEntity, tableName);
      }

      // The indexes of SINGLE_TABLE children go on the root's table, which
      // pass 1 created (or pass 1.5 extended with the children's columns).
      // An index a child inherits from the root resolves to the same name
      // and is skipped as already present.
      for (const { TargetEntity, tableName } of [...inOrder, ...stiChildren]) {
        await this.registerIndex(TargetEntity, tableName);

        // Create composite unique indexes.
        await this.registerUniqueIndexes(TargetEntity, tableName);

        // Create class-level composite indexes (@Index([...])).
        await this.registerCompositeIndexes(TargetEntity, tableName);

        // Create FULLTEXT (MySQL) / GIN+to_tsvector (PostgreSQL) indexes.
        await this.registerFullTextIndexes(TargetEntity, tableName);

        // Create JSON path indexes (PostgreSQL).
        await this.registerJsonIndexes(TargetEntity, tableName);
      }

      for (const { TargetEntity, tableName, metadata } of inOrder) {
        // Create foreign keys.
        await this.registerForeignKeys(TargetEntity, tableName);

        // TPT: register a FK from the child PK to the parent PK.
        // Inline-FK dialects (SQLite) embed this FK at CREATE TABLE time
        // via collectInlineForeignKeys(), so the ALTER pass is skipped.
        if (
          this.inheritanceResolver.isChildEntity(TargetEntity) &&
          this.driverSupportsAlterAddFk()
        ) {
          const tptStrategy = this.inheritanceResolver.getStrategy(TargetEntity);
          if (tptStrategy === "JOINED") {
            const root = this.inheritanceResolver.getRoot(TargetEntity);
            if (root) {
              const rootMeta = this.resolver.resolveEntityMetadata(root);
              const key = joinedKeyColumns(metadata.columns, rootMeta?.columns);
              const tptDriver = this.driverForEntity(TargetEntity);
              if (key && rootMeta && tptDriver) {
                const rootTableName = rootMeta.name;
                const fkName = this.namingStrategy.foreignKeyName(
                  tableName,
                  key.join("_"),
                  rootTableName,
                );
                try {
                  const fkExists = await tptDriver.hasForeignKey(tableName, fkName);
                  if (!fkExists && key.length > 1) {
                    await this.addCompositeForeignKeyThrough(
                      tptDriver,
                      tableName,
                      key,
                      rootTableName,
                      key,
                      fkName,
                      this.effectiveSchema(root),
                    );
                  } else if (!fkExists) {
                    await this.addForeignKeyThrough(
                      tptDriver,
                      tableName,
                      key[0],
                      rootTableName,
                      key[0],
                      fkName,
                      this.effectiveSchema(root),
                    );
                  }
                } catch (err) {
                  // SQLite: ALTER TABLE ADD CONSTRAINT is unsupported — skip the FK.
                  this.handleDdlError(
                    err,
                    `Could not create FK ${fkName} for TPT child table ${tableName} (may be unsupported by dialect)`,
                    this.activePolicy,
                  );
                }
              }
            }
          }
        }
      }

      // Pass 3: create ManyToMany join tables and their FKs.
      await this.registerManyToManyJoinTables(
        [...inOrder, ...stiChildren].map((e) => e.TargetEntity),
      );
    } else if (isDryRun) {
      for (const { tableName } of inOrder) {
        this.logger.info(
          `[dry-run] Would register FKs/indexes for ${tableName}`,
        );
      }
    }

    // On a table that already existed, only columns (and PostgreSQL enum
    // values) are compared. Say so once per boot rather than let a changed
    // default or a dropped @Index look applied.
    if (synchronize && entityList.some((e) => e.tableExisted)) {
      this.logger.info(
        `[sync] ${describeSynchronizeGaps(
          registeredEntities,
          this.ctx.getDialect(),
        )}`,
      );
    }
  }

  /**
   * PostgreSQL: creates the named ENUM types an entity's columns reference and
   * adds values that the entity declares but the type does not have yet.
   *
   * A PostgreSQL enum column is a reference to a user-defined type
   * (`"schema"."table_column_enum"`), so `CREATE TYPE` has to run before the
   * CREATE TABLE / ADD COLUMN that names it. Without this pass the statement
   * fails with `type ... does not exist` and `continueOnError` (default true)
   * downgrades it to a warning — leaving the table or the column silently
   * missing, and leaving a declared enum value unusable at INSERT time.
   *
   * Mode semantics: both operations are additive (CREATE TYPE, ALTER TYPE ...
   * ADD VALUE), so `"safe"` applies them. Safe declines narrowing and
   * destructive DDL; creating a type nothing references yet, and appending a
   * value no row can hold yet, are neither — and withholding them would break
   * the CREATE TABLE / ADD COLUMN that safe mode does perform. `"dry-run"`
   * logs the statements it would run.
   *
   * Removal is not synchronized: PostgreSQL cannot drop an enum value without
   * recreating the type (and rewriting every column that uses it), so values
   * present in the database but absent from the entity are reported, never
   * dropped.
   *
   * No-ops on MySQL (native inline `ENUM(...)` column type) and SQLite
   * (stored as TEXT) — those dialects carry the values in the column
   * definition itself, which the regular CREATE/ALTER path already handles.
   */
  private async syncEnumTypes(
    columns: ColumnMetadata[],
    tableName: string,
    policy: SynchronizePolicy,
    processed: Set<string>,
    options: Partial<EnumSyncRun> & { tableExisted?: boolean } = {},
  ): Promise<void> {
    if (!this.ctx.isPostgres()) return;
    const driver = this.ctx.getDriver() as PostgresDriver | undefined;
    if (!driver || typeof driver.hasEnumType !== "function") return;

    for (const col of columns as any[]) {
      if (col.options?.type !== "enum") continue;

      const columnName = col.name ?? col.propertyKey ?? "unknown";
      const enumName: string =
        col.options.enumName ?? `${tableName}_${columnName}_enum`;
      const values = mergeEnumValues(
        options.sharedValues?.get(enumName) ?? [],
        col.options.enumValues ?? [],
      );
      // A new table that names the same type still has to create it.
      if (options.tableExisted && values.length > 0) continue;
      if (processed.has(enumName)) continue;
      processed.add(enumName);

      if (values.length === 0) {
        this.logger.warn(
          `[sync] Column ${tableName}.${columnName} is type "enum" but declares no enumValues. ` +
            `PostgreSQL needs the value list to create type "${enumName}", so any DDL naming it will fail.`,
        );
        continue;
      }

      let exists = false;
      try {
        const rows = (await driver.hasEnumType(enumName)) as any[];
        exists = Array.isArray(rows) && rows.length > 0;
      } catch (err) {
        this.handleDdlError(
          err,
          `Failed to inspect enum type ${enumName}`,
          policy,
        );
        continue;
      }

      if (!exists) {
        await this.applyEnumChange(
          { enumName, addValues: values, removeValues: [], isNew: true },
          policy,
          options.logged,
        );
        continue;
      }

      let current: string[];
      try {
        const rows = await driver.listEnumValues(enumName);
        current = rows.map((r) => r.enumlabel);
      } catch (err) {
        this.handleDdlError(
          err,
          `Failed to read values of enum type ${enumName}`,
          policy,
        );
        continue;
      }
      await this.applyEnumChange(
        enumValueChange(enumName, values, current),
        policy,
        options.logged,
      );
    }
  }

  /**
   * The values of each enum type, merged over every entity of this connection.
   * Several columns can share a type, by `enumName` or because one names the
   * type another gets by default, and each may declare only some of its values.
   */
  private sharedEnumValues(
    entities: Iterable<EntityScannerMetadata>,
  ): Map<string, string[]> {
    const shared = new Map<string, string[]>();
    const scoped = this.ctx.getEntities();
    for (const metadata of entities) {
      const target = metadata.target as ClazzType<any>;
      if (scoped.length > 0 && !scoped.includes(target)) continue;
      const tableName = metadata.name || this.ctx.getNameStrategy(target);
      for (const col of withTableEnumValues(target, metadata.columns ?? []) as any[]) {
        if (col.options?.type !== "enum" || !col.options.enumValues) continue;
        const enumName: string =
          col.options.enumName ?? `${tableName}_${col.name ?? col.propertyKey}_enum`;
        shared.set(
          enumName,
          mergeEnumValues(shared.get(enumName) ?? [], col.options.enumValues),
        );
      }
    }
    return shared;
  }

  /** Creates an enum type, or adds the values it lacks. */
  private async applyEnumChange(
    change: EnumChange,
    policy: SynchronizePolicy,
    logged = new Set<string>(),
  ): Promise<void> {
    const { enumName, addValues, removeValues, isNew } = change;
    const driver = this.ctx.getDriver() as PostgresDriver;
    const isDryRun = policy.mode === "dry-run";
    const literal = (value: string) => `'${escapeSqlLiteral(value)}'`;
    /** Whether this boot has not logged the text yet, which it then has. */
    const first = (text: string) => !logged.has(text) && Boolean(logged.add(text));

    if (isNew) {
      const ddl = `CREATE TYPE ${enumName} AS ENUM (${addValues.map(literal).join(", ")})`;
      if (isDryRun) {
        // Another table's pass may have logged the type with more values.
        const values = addValues.filter((value) => first(`${enumName}.${value}`));
        if (values.length === addValues.length) this.logger.info(`[dry-run] Would ${ddl}`);
        return;
      }
      this.logDdl(`[sync] ${ddl}`, policy);
      try {
        await driver.createEnumType(enumName, addValues);
      } catch (err) {
        this.handleDdlError(err, `Failed to create enum type ${enumName}`, policy);
      }
      return;
    }

    for (const value of addValues) {
      const before = valueAfter(change, value);
      const ddl =
        `ALTER TYPE ${enumName} ADD VALUE IF NOT EXISTS ${literal(value)}` +
        (before === undefined ? "" : ` BEFORE ${literal(before)}`);
      if (isDryRun) {
        if (first(`${enumName}.${value}`)) this.logger.info(`[dry-run] Would ${ddl}`);
        continue;
      }
      this.logDdl(`[sync] ${ddl}`, policy);
      try {
        await driver.addEnumValue(
          enumName,
          value,
          before === undefined ? undefined : { before },
        );
      } catch (err) {
        this.handleDdlError(
          err,
          `Failed to add value "${value}" to enum type ${enumName}`,
          policy,
        );
      }
    }

    if (removeValues.length > 0) {
      const message =
        `[sync] Enum type ${enumName} still has ${removeValues
          .map((v) => `"${v}"`)
          .join(", ")}, which the entity no longer declares. ` +
        `PostgreSQL cannot drop an enum value in place, so it is left as is — write a migration if it must go.`;
      if (first(message)) this.logger.warn(message);
    }
  }

  /**
   * What tells two tables apart: the name, and on PostgreSQL the schema.
   * SQLite alone is sure to ignore the case of a table's name.
   */
  private tableKey(entity: ClazzType<any>, tableName: string): string {
    if (this.ctx.isPostgres()) return `${this.effectiveSchema(entity) ?? "public"}\0${tableName}`;
    return this.ctx.isMySqlFamily() ? tableName : tableName.toLowerCase();
  }

  /**
   * The entities of this connection that own a table, by {@link tableKey},
   * in the order `entities` lists them, as migrate:generate has them.
   */
  private entitiesByTable(
    entities: IterableIterator<EntityScannerMetadata>,
  ): Map<string, ClazzType<any>[]> {
    const scoped = this.ctx.getEntities();
    const tables = new Map<string, ClazzType<any>[]>();
    for (const { target, name } of entities) {
      const entity = target as ClazzType<any>;
      if (scoped.length > 0 && !scoped.includes(entity)) continue;
      if (tableOwnerEntity(entity) !== entity) continue;
      const key = this.tableKey(entity, name || this.ctx.getNameStrategy(entity));
      tables.set(key, [...(tables.get(key) ?? []), entity]);
    }
    // A SINGLE_TABLE child stands for its root's table there.
    const order = [...new Set(scoped.map((entity) => tableOwnerEntity(entity)))];
    for (const mapped of tables.values()) {
      mapped.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    }
    return tables;
  }

  /**
   * Runs SchemaDiff against already-existing tables to synchronize entity changes.
   */
  private async syncExistingTables(
    existingEntities: ClazzType<any>[],
    entityList: Array<{ TargetEntity: ClazzType<any>; tableName: string }>,
    entitiesByTable: ReadonlyMap<string, ClazzType<any>[]>,
    policy: SynchronizePolicy,
    enumRun: EnumSyncRun,
  ): Promise<void> {
    const connection = this.ctx.getConnection();
    if (!connection) return;

    const dialect = this.ctx.getDialect();
    const schema = this.ctx.getSchema();
    const queryRunner = { query: (s: any) => connection.query(s) };

    const schemaDiff = new SchemaDiff();

    let diff: SchemaDiffResult;
    try {
      // `detectDroppedTables` is deliberately left off: synchronize operates on
      // columns only and never drops a table, no matter the mode. A database
      // routinely holds tables this connection knows nothing about (other
      // services, other EntityManagers, migration bookkeeping), so entity
      // absence is not evidence that a table is obsolete. `diff.dropTables` is
      // therefore always empty here and has no consumer below — table removal
      // belongs to a migration the author reviewed.
      diff = await schemaDiff.diff(
        existingEntities,
        queryRunner,
        dialect,
        schema,
        {
          // The connected driver's builder decides the declared types, so an
          // ADD/ALTER COLUMN is spelled like the CREATE TABLE this server
          // version would get (MariaDB native UUID vs MySQL CHAR(36), ...).
          columnBuilder: createColumnDefinitionBuilder(
            dialect,
            schema,
            this.ctx.getDriver()?.getCapabilities?.(),
          ),
        },
      );
    } catch (err) {
      // Not a failing DDL statement but a failure to read what the
      // statements are computed from. Going on would skip every column
      // change of every existing table and boot against tables the entities
      // no longer match, so `continueOnError` does not downgrade it.
      const msg = err instanceof Error ? err.message : String(err);
      throw new OrmError(
        OrmErrorCode.SCHEMA_SYNC_FAILED,
        `[sync] Could not compare the entities with the existing tables, so no column change was applied: ${msg}`,
        "Fix the cause above, or set synchronize to false and apply schema changes with migrations.",
        { cause: err },
      );
    }

    for (const difference of diff.primaryKeyDifferences ?? []) {
      // Not on every boot when it refuses no row (see PrimaryKeyDifference).
      if (difference.columns === "compatible" && difference.notGenerated === undefined) continue;
      this.logger.warn(`[sync] ${describePrimaryKeyDifference(difference)}`);
    }

    // addTables was already handled in pass 1, so skip it here (we only process existing tables here).

    // Collect FK columns (so they can be excluded from DROP), and the schema
    // each table lives in so ALTER/DROP for a pinned entity go through the
    // driver view bound to that schema.
    const fkColumnsPerTable = new Map<string, Set<string>>();
    const tableSchemas = new Map<string, string | undefined>();
    for (const { TargetEntity, tableName } of entityList) {
      const mapped = entitiesByTable.get(this.tableKey(TargetEntity, tableName)) ?? [TargetEntity];
      fkColumnsPerTable.set(
        tableName.toLowerCase(),
        new Set(mapped.flatMap((entity) => [...this.collectForeignKeyColumns(entity)])),
      );
      tableSchemas.set(tableName.toLowerCase(), this.effectiveSchema(TargetEntity));
    }

    await this.applySchemaDiff(
      diff,
      fkColumnsPerTable,
      policy,
      dialect,
      tableSchemas,
      enumRun,
    );
  }

  /**
   * Applies a SchemaDiffResult according to the selected policy.
   */
  private async applySchemaDiff(
    diff: SchemaDiffResult,
    fkColumnsPerTable: Map<string, Set<string>>,
    policy: SynchronizePolicy,
    dialect: SchemaDialect,
    tableSchemas?: Map<string, string | undefined>,
    enumRun?: EnumSyncRun,
  ): Promise<void> {
    const driver = this.ctx.getDriver();
    if (!driver) return;
    // Column DDL that the driver qualifies itself (addColumn / dropColumn)
    // has to run through the view bound to the table's schema; raw DDL built
    // here already goes through ctx.wrapTable() and stays on the base driver.
    const driverForTable = (tableName: string): ISqlDriver =>
      this.driverFor(tableSchemas?.get(tableName.toLowerCase())) ?? driver;

    const mode = policy.mode;
    const isDryRun = mode === "dry-run";
    const isSafe = mode === "safe";
    const isFull = mode === true;

    // Changes that "safe" mode declines to apply. Collected here and reported
    // once at the end so a safe-mode boot is never silent about the schema
    // drift it left in place.
    const safeSkipped: SkippedSafeChange[] = [];

    // 0. ENUM TYPES (PostgreSQL): created, or given their new values, before
    // the statements that name them.
    for (const change of diff.enumChanges ?? []) {
      // The diff covers existing tables only; a new one may declare the value.
      const shared = enumRun?.sharedValues.get(change.enumName) ?? [];
      const removeValues = change.removeValues.filter((v) => !shared.includes(v));
      await this.applyEnumChange({ ...change, removeValues }, policy, enumRun?.logged);
    }

    // 1. RENAME COLUMNS (only in true mode; safe reports and skips). First, so
    // that every other change finds the column under the name the entity
    // declares: its own ALTER, and a computed column that reads it.
    let renamesFailed = false;
    if ((isFull || isDryRun) && diff.renamedColumns) {
      for (const rename of diff.renamedColumns) {
        const ddl = `ALTER TABLE ${this.ctx.wrapTable(rename.tableName)} RENAME COLUMN ${this.ctx.wrap(rename.oldColumnName)} TO ${this.ctx.wrap(rename.newColumnName)}`;
        // A rename moves existing rows under a new name and cannot be undone
        // by re-running the sync, so it answers to failOnDestructiveChange
        // like a DROP does.
        this.assertDestructiveAllowed(
          "RENAME COLUMN",
          `${rename.tableName}.${rename.oldColumnName} → ${rename.newColumnName}`,
          policy,
        );
        if (isDryRun) {
          this.logger.info(`[dry-run] ${ddl}`);
        } else {
          this.logger.warn(
            `[sync] Renaming column ${rename.tableName}.${rename.oldColumnName} → ${rename.newColumnName}`,
          );
          this.logDdl(`[sync] ${ddl}`, policy);
          try {
            await driver.executeRaw(ddl);
          } catch (err) {
            renamesFailed = true;
            this.handleDdlError(
              err,
              `Failed to rename column ${rename.tableName}.${rename.oldColumnName} → ${rename.newColumnName}`,
              policy,
            );
          }
        }
      }
    } else if (isSafe && diff.renamedColumns) {
      for (const rename of diff.renamedColumns) {
        safeSkipped.push({
          kind: "RENAME COLUMN",
          target: `${rename.tableName}.${rename.oldColumnName} → ${rename.newColumnName}`,
          ddl: `ALTER TABLE ${this.ctx.wrapTable(rename.tableName)} RENAME COLUMN ${this.ctx.wrap(rename.oldColumnName)} TO ${this.ctx.wrap(rename.newColumnName)}`,
        });
      }
    }

    // 2. ADD COLUMNS (runs for both true and safe modes)
    for (const col of diff.addColumns) {
      const typeDef = this.buildAddColumnTypeDef(col, dialect);
      if (isDryRun) {
        this.logger.info(
          `[dry-run] ALTER TABLE ${col.tableName} ADD COLUMN ${col.columnName} ${typeDef}`,
        );
      } else {
        this.logger.info(
          `[sync] Adding column ${col.tableName}.${col.columnName} (${typeDef})`,
        );
        try {
          await driverForTable(col.tableName).addColumn(
            col.tableName,
            col.columnName,
            typeDef,
          );
        } catch (err) {
          // Don't abort the entire diff on a single column failure when
          // continueOnError is true — a type-incompatible column rename or a
          // NOT NULL add against a populated column should be surfaced and
          // skipped, not crash the remaining add/alter ops. When
          // continueOnError is false, handleDdlError() rethrows.
          this.handleDdlError(
            err,
            `Failed to add column ${col.tableName}.${col.columnName}`,
            policy,
          );
        }
      }
    }

    // 2.5. ADD COMPUTED COLUMNS (ADD semantics: runs for both true and safe).
    // Rendered through the shared ColumnDefinitionBuilder — the same
    // generated-column definition CREATE TABLE and migrate:generate emit.
    // Note: older SQLite (< 3.31, and STORED adds on many versions) rejects
    // these ALTERs — the driver error surfaces through handleDdlError(),
    // never a silent skip.
    if (diff.addComputedColumns?.length) {
      const computedDefBuilder = createColumnDefinitionBuilder(
        dialect,
        this.ctx.getSchema(),
        driver.getCapabilities?.(),
      );
      for (const change of diff.addComputedColumns) {
        let def: string;
        try {
          def = computedDefBuilder.buildComputedColumnDef(change.column, {
            columnName: change.column.name,
            tableName: change.tableName,
          });
        } catch (err) {
          this.handleDdlError(
            err,
            `Failed to render computed column ${change.tableName}.${change.column.name}`,
            policy,
          );
          continue;
        }
        const ddl = `ALTER TABLE ${this.ctx.wrapTable(change.tableName)} ADD COLUMN ${def}`;
        if (isDryRun) {
          this.logger.info(`[dry-run] ${ddl}`);
        } else {
          this.logger.info(
            `[sync] Adding computed column ${change.tableName}.${change.column.name}`,
          );
          this.logDdl(`[sync] ${ddl}`, policy);
          try {
            await driver.executeRaw(ddl);
          } catch (err) {
            this.handleDdlError(
              err,
              `Failed to add computed column ${change.tableName}.${change.column.name}`,
              policy,
            );
          }
        }
      }
    }

    // 3. ALTER COLUMNS (only in true mode; safe reports and skips)
    if (isFull || isDryRun) {
      // A constraint is added again under the new names of its columns, so
      // after a failed rename none is taken off.
      const linked = renamesFailed ? undefined : diff.linkedColumns;
      for (const step of columnChangeSteps(diff.alterColumns, linked)) {
        await this.applyColumnChanges(step, policy, dialect);
      }
    } else if (isSafe) {
      for (const col of diff.alterColumns) {
        // A null DDL means the dialect cannot express the change at all
        // (SQLite), which buildAlterColumnDDL() already warns about — it is
        // not a change the "safe" policy is holding back.
        const ddl = this.buildAlterColumnDDL(col, dialect);
        if (!ddl) continue;
        safeSkipped.push({
          kind: "ALTER COLUMN",
          target: `${col.tableName}.${col.columnName}`,
          ddl,
        });
      }
    }

    // 4. DROP COLUMNS (only in true mode; safe reports and skips)
    let drops = diff.dropColumns;
    while (drops.length > 0) {
      const col = drops[0];
      drops = drops.slice(1);
      // FK columns are excluded from DROP (they are managed in pass 2).
      const tableFkCols = fkColumnsPerTable.get(col.tableName.toLowerCase());
      if (tableFkCols?.has(col.columnName.toLowerCase())) continue;

      const target = `${col.tableName}.${col.columnName}`;
      const indexes = col.blockingIndexes ?? [];
      const logged = dropColumnSql(
        col.tableName,
        col.columnName,
        indexes,
        dialect,
        (name) => name,
      );

      if (isSafe) {
        safeSkipped.push({ kind: "DROP COLUMN", target, ddl: logged.join("; ") });
        continue;
      }
      if (!isFull && !isDryRun) continue;

      this.assertDestructiveAllowed("DROP COLUMN", target, policy);

      if (isDryRun) {
        for (const ddl of logged) this.logger.info(`[dry-run] ${ddl}`);
        continue;
      }
      this.logger.warn(
        `[sync] Dropping column ${target}` +
          (indexes.length > 0
            ? ` and the indexes that use it: ${indexes.map((index) => index.indexName).join(", ")}`
            : ""),
      );
      for (const ddl of logged) this.logDdl(`[sync] ${ddl}`, policy);
      try {
        if (indexes.length === 0) {
          await driverForTable(col.tableName).dropColumn(col.tableName, col.columnName);
        } else {
          const statements = dropColumnSql(
            this.ctx.wrapTable(col.tableName),
            col.columnName,
            indexes,
            dialect,
            (name) => this.ctx.wrap(name),
          );
          // All or nothing: a column that cannot go keeps its indexes.
          const run = async (target: ISqlDriver) => {
            for (const statement of statements) await target.executeRaw(statement);
          };
          if (statements.length > 1 && driver.runInTransaction) {
            await driver.runInTransaction((session) => run(session.driver));
          } else {
            await run(driver);
          }
        }
      } catch (err) {
        this.handleDdlError(err, `Failed to drop column ${target}`, policy);
        // The others were planned as if it had gone, its indexes included.
        const connection = this.ctx.getConnection();
        if (connection) {
          drops = await new SchemaDiff()
            .planColumnDrops(
              { dropColumns: drops },
              { query: (statement: any) => connection.query(statement) },
              dialect,
            )
            .catch(() => drops);
        }
      }
    }

    this.reportRenameCandidates(diff, policy);
    this.reportSafeModeSkips(safeSkipped, policy);
  }

  /**
   * Reports add/drop pairs that could be renames but were not applied as one.
   *
   * The diff only renames when the entity declares `renamedFrom` or the two
   * names read as the same column; anything else runs as the declared drop +
   * add. That is the safe reading — a wrong rename leaves the dropped
   * column's rows under the new name — but it is only safe if the author
   * hears about it, so every refused pair is named here in every mode.
   */
  private reportRenameCandidates(
    diff: SchemaDiffResult,
    policy: SynchronizePolicy,
  ): void {
    const candidates = diff.renameCandidates ?? [];
    if (candidates.length === 0) return;

    for (const candidate of candidates) {
      const olds = candidate.candidateColumns
        .map((c) => `"${c}"`)
        .join(", ");
      const why =
        candidate.reason === "ambiguous"
          ? `several dropped columns of the same type could be it (${olds})`
          : `the dropped column ${olds} has the same type but an unrelated name`;
      this.logger.warn(
        `[sync] ${candidate.tableName}.${candidate.newColumnName} is being added while ${why}. ` +
          `Treating it as a new column: nothing is copied from ${candidate.candidateColumns[0]}. ` +
          `If it is a rename, declare @Column({ renamedFrom: "${candidate.candidateColumns[0]}" }) ` +
          `(or write a migration) before this sync runs.`,
      );
      this.logDdl(
        `[rename candidate] ALTER TABLE ${this.ctx.wrapTable(candidate.tableName)} RENAME COLUMN ${this.ctx.wrap(candidate.candidateColumns[0])} TO ${this.ctx.wrap(candidate.newColumnName)}`,
        policy,
      );
    }
  }

  /**
   * Reports the alter/drop/rename changes that `"safe"` mode declined to apply.
   *
   * Safe mode used to drop them on the floor without a word, so a clean boot
   * log was indistinguishable from a fully synchronized schema — a shortened
   * varchar or a renamed column stayed invisible until the first INSERT failed.
   * #331 added `logDDL` for DDL visibility, but the flag only ever reached the
   * execution branches, which safe mode never enters.
   */
  private reportSafeModeSkips(
    skipped: SkippedSafeChange[],
    policy: SynchronizePolicy,
  ): void {
    if (skipped.length === 0) return;

    const countByKind = new Map<string, number>();
    for (const change of skipped) {
      countByKind.set(change.kind, (countByKind.get(change.kind) ?? 0) + 1);
    }
    const breakdown = Array.from(countByKind.entries())
      .map(([kind, count]) => `${count} ${kind}`)
      .join(", ");

    const SAMPLE_SIZE = 3;
    const sample = skipped
      .slice(0, SAMPLE_SIZE)
      .map((change) => change.target)
      .join(", ");
    const more =
      skipped.length > SAMPLE_SIZE
        ? `, +${skipped.length - SAMPLE_SIZE} more`
        : "";

    const hint = policy.logDDL
      ? "Apply them with synchronize.mode: true or a migration."
      : "Apply them with synchronize.mode: true or a migration; set synchronize.logDDL: true to log each skipped statement.";

    this.logger.warn(
      `[sync] safe mode skipped ${skipped.length} schema change(s): ${breakdown} (${sample}${more}). ${hint}`,
    );

    for (const change of skipped) {
      this.logDdl(`[skipped: safe mode] ${change.ddl}`, policy);
    }
  }

  /**
   * Emits a DDL log entry at info level when `policy.logDDL` is true.
   * The default mode is silent so existing tests that count info-level
   * statements are unaffected.
   */
  private logDdl(message: string, policy: SynchronizePolicy): void {
    if (policy.logDDL) {
      this.logger.info(message);
    }
  }

  /**
   * Produces only the pure type string from a ColumnChange.
   * Includes ENUM values, length, and precision/scale.
   * Examples: "VARCHAR(255)", "ENUM('a','b')", "DECIMAL(10,2)".
   */
  private buildColumnTypeExpr(col: ColumnChange): string {
    let type = col.columnType ?? "VARCHAR(255)";

    // For ENUM types, include the value list from enumValues.
    // #286: escape backslashes too, not just single quotes — under MySQL's
    // default `NO_BACKSLASH_ESCAPES = OFF` mode a trailing `\` will swallow
    // the closing `'` and let the next value continue as raw DDL.
    const isENUM = type.toUpperCase().startsWith("ENUM");
    if (isENUM && col.enumValues && col.enumValues.length > 0) {
      const values = col.enumValues
        .map((v: string) => `'${escapeSqlLiteral(v)}'`)
        .join(",");
      type = `ENUM(${values})`;
    }

    return withDeclaredSize(type, col);
  }

  /**
   * Produces the ADD COLUMN type-definition string from a ColumnChange.
   * Examples: "VARCHAR(255) NULL", "INT NOT NULL DEFAULT 0".
   *
   * A declared `@Column({ default })` is added with the column, as CREATE
   * TABLE adds it, so existing rows and later inserts get that value.
   * SQLite cannot ADD COLUMN with an expression default; there the column
   * is added as if it declared none, and the gap is reported.
   *
   * For non-nullable columns without a declared default, being backfilled
   * into existing rows, a type-appropriate default is used (#177):
   *   - String types (VARCHAR, TEXT, CHAR, LONGTEXT) -> DEFAULT ''
   *   - Numeric types (INT, BIGINT, FLOAT, etc.) -> DEFAULT 0
   *   - Boolean -> DEFAULT FALSE (pg/sqlite) or DEFAULT 0 (mysql)
   *   - Datetime/timestamp/date -> forced NULL (no safe default)
   *   - Enum -> forced NULL (any default would invent a domain value)
   *   - Other types (JSON, BLOB, etc.) -> forced NULL (no safe default)
   *
   * A forced-NULL fall-through means the shipped column is weaker than the
   * entity declares, so it is reported rather than applied silently.
   */
  private buildAddColumnTypeDef(col: ColumnChange, dialect: SchemaDialect): string {
    const type = this.buildColumnTypeExpr(col);
    const declaredDefault = addColumnDefaultClause(col.defaultValue, dialect);
    if (dialect === "sqlite" && isExpressionDefault(col.defaultValue)) {
      this.logger.warn(
        `[sync] SQLite cannot add column ${col.tableName}.${col.columnName} with its expression default ${String(col.defaultValue)}. ` +
          `It is added without it, so existing rows and inserts that leave the column out do not get that value. Recreate the table in a migration to apply it.`,
      );
    }

    if (col.nullable !== false) {
      return `${type} NULL${declaredDefault}`;
    }
    if (declaredDefault) {
      return `${type} NOT NULL${declaredDefault}`;
    }

    // Type-appropriate default for NOT NULL backfill (#177)
    const upperType = type.toUpperCase();

    // ENUM is excluded on purpose: `''` is only a legal default when the empty
    // string is one of the declared values, so MySQL rejects
    // `ENUM('a','b') NOT NULL DEFAULT ''` outright (1067), and PostgreSQL's
    // enum arrives here as a quoted type name. Picking a real member as the
    // backfill value would silently invent data, so the column is added
    // nullable instead — see the fall-through below.
    if (/^(VARCHAR|TEXT|CHAR|LONGTEXT|MEDIUMTEXT|TINYTEXT)/.test(upperType)) {
      return `${type} NOT NULL DEFAULT ''`;
    }
    if (/^(INT|BIGINT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL|SMALLINT|TINYINT|SERIAL|INTEGER|MEDIUMINT)/.test(upperType)) {
      return `${type} NOT NULL DEFAULT 0`;
    }
    if (/^(BOOL|BOOLEAN)/.test(upperType)) {
      const defaultVal = this.ctx.isMySqlFamily() ? "0" : "FALSE";
      return `${type} NOT NULL DEFAULT ${defaultVal}`;
    }

    // Datetime/timestamp/date, enum, and other types (JSON, JSONB, BLOB,
    // BYTEA, ARRAY, etc.) cannot have a safe universal default — force
    // nullable so existing rows survive the ADD COLUMN.
    this.logger.warn(
      `[sync] Column ${col.tableName}.${col.columnName} is declared NOT NULL, but ${type} has no safe backfill default. ` +
        `It is added as NULL, and existing rows keep NULL. Backfill the column and enforce NOT NULL in a migration if it must be required.`,
    );
    return `${type} NULL`;
  }

  /**
   * Changes a column, or on MySQL the columns that foreign keys join, with
   * those constraints off. A failure on the way puts the columns and the
   * constraints of the step back as they were, since MySQL cannot roll back
   * DDL and a constraint left out would let any value in.
   */
  private async applyColumnChanges(
    { columns, foreignKeys, lengthsOnly }: LinkedColumnChanges,
    policy: SynchronizePolicy,
    dialect: SchemaDialect,
  ): Promise<void> {
    const driver = this.ctx.getDriver();
    if (!driver) return;
    const isDryRun = policy.mode === "dry-run";

    let changes: Array<{ col: ColumnChange; statements: string[]; what: string }> = [];
    for (const col of columns) {
      const ddl = this.buildAlterColumnDDL(col, dialect);
      if (!ddl) continue; // SQLite: unsupported
      const typeChange = `${col.currentColumnType ?? col.currentType} → ${col.columnType}`;
      if (this.isNarrowingAlter(col)) {
        this.assertDestructiveAllowed(
          "ALTER COLUMN (narrowing)",
          `${col.tableName}.${col.columnName} (${typeChange})`,
          policy,
        );
      }
      changes.push({
        col,
        statements: [
          ddl,
          ...(col.typeChanged === false
            ? []
            : alterSequenceSql(col, this.buildColumnTypeExpr(col))),
        ],
        what:
          col.typeChanged === false
            ? `nullability ${col.currentNullable ? "NULL" : "NOT NULL"} → ${col.nullable === false ? "NOT NULL" : "NULL"}`
            : typeChange,
      });
    }

    const drops = foreignKeys.map(dropLinkedForeignKeySql);
    const adds = foreignKeys.map(addLinkedForeignKeySql);
    if (isDryRun) {
      for (const statement of [...drops, ...changes.flatMap((c) => c.statements), ...adds]) {
        this.logger.info(`[dry-run] ${statement}`);
      }
      return;
    }

    if (lengthsOnly) {
      const refused: typeof changes = [];
      for (const change of changes) {
        try {
          for (const statement of change.statements) await driver.executeRaw(statement);
          this.logger.warn(
            `[sync] Altered column ${change.col.tableName}.${change.col.columnName}: ${change.what}`,
          );
          for (const statement of change.statements) this.logDdl(`[sync] ${statement}`, policy);
        } catch {
          refused.push(change);
        }
      }
      if (refused.length === 0) return;
      changes = refused;
    }

    /** What undoes the statements that have run, the last one first. */
    const undo: string[] = [];
    const run = async (statement: string, reverse?: string) => {
      this.logDdl(`[sync] ${statement}`, policy);
      await driver.executeRaw(statement);
      if (reverse) undo.unshift(reverse);
    };
    let step = "";
    try {
      for (const [i, fk] of foreignKeys.entries()) {
        step = `Failed to drop foreign key ${fk.tableName}.${fk.constraintName}`;
        await run(drops[i], adds[i]);
      }
      for (const { col, statements, what } of changes) {
        step = `Failed to alter column ${col.tableName}.${col.columnName}`;
        this.logger.warn(`[sync] Altering column ${col.tableName}.${col.columnName}: ${what}`);
        for (const statement of statements) {
          await run(
            statement,
            foreignKeys.length > 0
              ? `ALTER TABLE ${this.ctx.wrapTable(col.tableName)} MODIFY COLUMN ${this.ctx.wrap(col.columnName)} ${mySqlModifyDefinition(col, this.buildColumnTypeExpr(col), "down")}`
              : undefined,
          );
        }
      }
      for (const [i, fk] of foreignKeys.entries()) {
        step = `Failed to add foreign key ${fk.tableName}.${fk.constraintName} again`;
        await run(adds[i], drops[i]);
      }
    } catch (err) {
      if (undo.length > 0) await this.undoColumnChanges(undo, policy);
      this.handleDdlError(err, step, policy);
    }
  }

  /**
   * MySQL: runs the statements that undo a failed step, in one session that
   * does not check foreign keys. A constraint that was there goes back
   * whatever the rows are, as it was before.
   */
  private async undoColumnChanges(
    statements: string[],
    policy: SynchronizePolicy,
  ): Promise<void> {
    const left = [...statements];
    const byHand = (statement: string, err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[sync] Could not put back what the failed change had altered (${reason}). Run this by hand: ${statement}`,
      );
    };
    const undoIn = async (driver: ISqlDriver) => {
      while (left.length > 0) {
        const statement = left.shift()!;
        this.logDdl(`[sync] ${statement}`, policy);
        await driver.executeRaw(statement).catch((err: unknown) => byHand(statement, err));
      }
    };
    const driver = this.ctx.getDriver();
    if (!driver) return;
    try {
      if (!driver.runInTransaction) return await undoIn(driver);
      await driver.runInTransaction(async ({ driver: session }) => {
        await session.executeRaw(
          "SET @stg_foreign_key_checks = @@SESSION.foreign_key_checks, SESSION foreign_key_checks = 0",
        );
        try {
          await undoIn(session);
        } finally {
          await session.executeRaw("SET SESSION foreign_key_checks = @stg_foreign_key_checks");
        }
      });
    } catch (err) {
      // No connection, for one. The caller reports what failed first.
      for (const statement of left) byHand(statement, err);
    }
  }

  /**
   * Generates ALTER COLUMN DDL for the appropriate dialect.
   * Returns null for SQLite, which does not support ALTER COLUMN TYPE.
   */
  private buildAlterColumnDDL(
    col: ColumnChange,
    dialect: SchemaDialect,
  ): string | null {
    const typeExpr = this.buildColumnTypeExpr(col);
    const tableName = this.ctx.wrapTable(col.tableName);
    const columnName = this.ctx.wrap(col.columnName);

    if (dialect === "sqlite") {
      const what =
        col.typeChanged === false
          ? `column nullability for ${col.tableName}.${col.columnName}`
          : `ALTER COLUMN TYPE for ${col.tableName}.${col.columnName} (${col.currentType} → ${typeExpr})`;
      this.logger.warn(`[sync] SQLite does not support ${what}. Skipping.`);
      return null;
    }

    if (dialect === "mysql") {
      return `ALTER TABLE ${tableName} MODIFY COLUMN ${columnName} ${mySqlModifyDefinition(col, typeExpr, "up")}`;
    }

    // PostgreSQL: TYPE and nullability are independent ALTER actions and a
    // single ALTER TABLE may carry both. A nullability-only change
    // (typeChanged === false) skips the TYPE rewrite — `ALTER COLUMN ... TYPE`
    // forces a full table rewrite even when the type is unchanged.
    const actions: string[] = [];
    if (col.typeChanged !== false) {
      actions.push(...postgresTypeActions(col, columnName, typeExpr, "up"));
    }
    const targetNullable = col.nullable !== false;
    if (col.currentNullable !== undefined && col.currentNullable !== targetNullable) {
      actions.push(
        targetNullable
          ? `ALTER COLUMN ${columnName} DROP NOT NULL`
          : `ALTER COLUMN ${columnName} SET NOT NULL`,
      );
    }
    if (actions.length === 0) return null;
    return `ALTER TABLE ${tableName} ${actions.join(", ")}`;
  }

  /**
   * Collects FK join-column names from the entity's @ManyToOne/@OneToOne relations.
   * Used to exclude these columns from DROP COLUMN operations.
   */
  private collectForeignKeyColumns(TargetEntity: ClazzType<any>): Set<string> {
    const fkColumns = new Set<string>();
    // The entity's own relations — which, for a JOINED child, still cover an
    // inherited join column an earlier version copied onto the child's table
    // — and those of the table: a SINGLE_TABLE child's live on its root's.
    const { manyToOnes, oneToOnes } = this.tableRelations(TargetEntity);
    for (const rel of [
      ...this.resolver.resolveManyToOneMetadata(TargetEntity),
      ...this.resolver.resolveOneToOneMetadata(TargetEntity),
      ...manyToOnes.map((r) => r.relation),
      ...oneToOnes.map((r) => r.relation),
    ]) {
      for (const ref of relationJoinColumns(rel)) fkColumns.add(ref.name.toLowerCase());
    }
    return fkColumns;
  }

  /**
   * Resolves the SQL column type for the primary key of an entity.
   * Falls back to the driver's castType("int") if no PK metadata is found.
   * Used to derive correct join column types for ManyToMany tables (#178).
   */
  private resolvePkColumnType(entityClass: ClazzType<any>): string {
    const columns = (Reflect.getMetadata(
      COLUMN_TOKEN,
      entityClass.prototype,
    ) ?? []) as ColumnMetadata[];
    return this.columnSqlType(columns.find((c) => c.options?.primary));
  }

  /**
   * The SQL type of a column, as a join column holding its values takes it
   * (with the length of a varchar/char key); the driver's int type when the
   * column or its type is unknown.
   */
  private columnSqlType(pkCol: ColumnMetadata | undefined): string {
    const driver = this.ctx.getDriver();
    if (!pkCol || !pkCol.options?.type || !driver) {
      return driver ? driver.castType("int") : "INT";
    }
    const { precision, scale, length } = pkCol.options;
    let sqlType = driver
      .castType(pkCol.options.type)
      .replace("$precision", String(precision ?? 10))
      .replace("$scale", String(scale ?? 2))
      .replace("$n", String(length ?? 1));
    // Append length for varchar/char PK types
    const colType = pkCol.options.type;
    if (length && length > 0 && !sqlType.includes("(")
        && (colType === "varchar" || colType === "char")) {
      sqlType = `${sqlType}(${length})`;
    }
    return sqlType;
  }

  /**
   * Registers the table's unique indexes: each `@UniqueIndex`, and the join
   * columns of each owning `@OneToOne` (see {@link oneToOneUniqueKeys}).
   */
  async registerUniqueIndexes(TargetEntity: ClazzType<any>, tableName: string) {
    const uniqueIndexes = tableUniqueIndexes(TargetEntity);
    // The join columns on this table: a JOINED child's table does not hold
    // the root's. The resolver may be a partial mock in unit tests.
    const oneToOnes =
      typeof this.resolver?.resolveOneToOneMetadata === "function"
        ? this.tableRelations(TargetEntity).oneToOnes.map((r) => r.relation)
        : [];

    if (uniqueIndexes.length === 0 && oneToOnes.length === 0) return;

    const driver = this.driverForEntity(TargetEntity);

    // Build property-to-column name map to resolve @UniqueIndex() property
    // keys (#176), including @RelationColumn FK shadow properties and
    // relation names, so an index on e.g. `workspaceId` or `workspace`
    // targets the real `workspace_id` column.
    const colMeta = (Reflect.getMetadata(
      COLUMN_TOKEN,
      TargetEntity.prototype,
    ) ?? []) as ColumnMetadata[];
    // ctx may be a partial mock in unit tests, so guard the resolver access.
    const propColMap = buildKeyColumnMap(
      { target: TargetEntity, columns: colMeta },
      typeof this.ctx.getResolver === "function"
        ? this.ctx.getResolver()
        : undefined,
    );

    // Resolve property keys to actual DB column names (#176)
    const declared = uniqueIndexes.map((uq) => ({
      columns: uq.columns.map((col) => propColMap.get(col) ?? col),
      name: uq.name,
      oneToOne: false,
    }));
    const primaryKey = colMeta
      .filter((col) => col.options?.primary)
      .map((col) => col.name);
    const implicit = oneToOneUniqueKeys(oneToOnes, [
      primaryKey,
      ...declared.map((uq) => uq.columns),
    ]).map((columns) => ({ columns, name: undefined, oneToOne: true }));

    const existing = await this.existingIndexes(driver, tableName);
    for (const uq of [...declared, ...implicit]) {
      const resolvedColumns = uq.columns;
      const indexName =
        uq.name ??
        fitGeneratedIndexName(
          this.namingStrategy.uniqueIndexName(tableName, resolvedColumns),
          this.dialect(),
        );

      if (!existing.has(indexName)) {
        try {
          await driver?.addCompositeUniqueIndex(tableName, resolvedColumns, indexName);
          existing.add(indexName);
        } catch (err) {
          // A schema-drift state (e.g. snake/camel column rename mid-flight)
          // can leave a UniqueIndex pointing at a column that doesn't exist
          // yet. Log and continue so a single broken constraint doesn't
          // kill app boot — registerFullTextIndexes uses the same pattern.
          // A @OneToOne's index also fails on rows that already share a
          // related row.
          this.handleDdlError(
            err,
            `Could not create unique index ${indexName} on ${tableName}(${resolvedColumns.join(", ")})` +
              (uq.oneToOne
                ? `. It keeps the @OneToOne one-to-one; if rows already share a related row, remove the duplicates or set unique: false on the relation`
                : ""),
            this.activePolicy,
          );
        }
      }
    }
  }

  /**
   * Creates ManyToMany join tables and their FK constraints.
   * Only processes the owning side (the side that declares joinTable); duplicates are prevented via a Set.
   * Join column types are derived from the actual PK types of the referenced entities (#178).
   */
  async registerManyToManyJoinTables(entities: ClazzType<any>[]) {
    const processedTables = new Set<string>();

    for (const entity of entities) {
      const m2mMeta = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
        []) as ManyToManyMetadata<any>[];
      // The join table follows the owning side's schema: DDL runs through the
      // owner's driver view, and the table is pinned alongside the owner so
      // runtime queries address it the same way. A SINGLE_TABLE child is
      // where its root is.
      const driver = this.driverForEntity(tableOwnerEntity(entity));
      const ownerPinnedSchema = this.resolvePinnedSchema(tableOwnerEntity(entity));

      for (const rel of m2mMeta) {
        if (!rel.joinTable) continue;

        const {
          name: joinTableName,
          joinColumn,
          inverseJoinColumn,
        } = rel.joinTable;
        if (processedTables.has(joinTableName)) continue;
        processedTables.add(joinTableName);
        if (ownerPinnedSchema) {
          this.pinTable(joinTableName, ownerPinnedSchema);
        }

        // Look up the entity's table name (@Entity name takes priority).
        const ownerEntityMeta = Reflect.getMetadata(ENTITY_TOKEN, entity) as
          | { name?: string }
          | undefined;
        const ownerTable = ownerEntityMeta?.name ?? entity.name;

        const relatedEntity = rel.getRelatedEntity() as ClazzType<any>;
        const relatedEntityMeta = Reflect.getMetadata(
          ENTITY_TOKEN,
          relatedEntity,
        ) as { name?: string } | undefined;
        const relatedTable = relatedEntityMeta?.name ?? relatedEntity.name;

        // The FK DDL below spells both sides through wrapTable(), which reads
        // the pins. registerEntities() records them in pass 1, but this method
        // is public — make sure the pins exist even when it runs on its own.
        if (ownerPinnedSchema) {
          this.pinTable(ownerTable, ownerPinnedSchema);
        }
        const relatedPinnedSchema = this.resolvePinnedSchema(tableOwnerEntity(relatedEntity));
        if (relatedPinnedSchema) {
          this.pinTable(relatedTable, relatedPinnedSchema);
        }

        // 1. Look up the owning-side and inverse-side PKs (needed both for
        //    inline FK clauses at CREATE time and the ALTER-based FK pass).
        const ownerColumns = (Reflect.getMetadata(
          COLUMN_TOKEN,
          entity.prototype,
        ) ?? []) as ColumnMetadata[];
        const ownerPk = ownerColumns.find((c) => c.options?.primary)?.name;

        const relatedColumns = (Reflect.getMetadata(
          COLUMN_TOKEN,
          relatedEntity.prototype,
        ) ?? []) as ColumnMetadata[];
        const relatedPk = relatedColumns.find((c) => c.options?.primary)?.name;

        const ownerFkName = this.namingStrategy.foreignKeyName(
          joinTableName,
          joinColumn,
          ownerTable,
        );
        const relatedFkName = this.namingStrategy.foreignKeyName(
          joinTableName,
          inverseJoinColumn,
          relatedTable,
        );

        const canAlterFk = this.driverSupportsAlterAddFk();

        // 2. Create the join table (IF NOT EXISTS — safe across restarts).
        const hasTable = await driver?.hasTable(joinTableName);
        if (!hasTable || (hasTable as any[]).length === 0) {
          // wrapTable() keeps the plain name for an unpinned table and emits
          // `"schema"."table"` for a pinned one.
          const wJoinTable = this.ctx.wrapTable(joinTableName);
          const wJoinCol = this.ctx.wrap(joinColumn);
          const wInvCol = this.ctx.wrap(inverseJoinColumn);
          // Derive join column types from actual PK types (#178)
          const ownerPkType = this.resolvePkColumnType(entity);
          const relatedPkType = this.resolvePkColumnType(relatedEntity);
          let body = `${wJoinCol} ${ownerPkType} NOT NULL, ${wInvCol} ${relatedPkType} NOT NULL, PRIMARY KEY (${wJoinCol}, ${wInvCol})`;
          // Inline-FK dialects (SQLite) cannot ALTER TABLE ADD CONSTRAINT,
          // so the join table FKs must be part of CREATE TABLE.
          if (!canAlterFk) {
            if (ownerPk) {
              body += `, CONSTRAINT ${this.ctx.wrap(ownerFkName)} FOREIGN KEY (${wJoinCol}) REFERENCES ${this.ctx.wrapTable(ownerTable)}(${this.ctx.wrap(ownerPk)}) ON DELETE CASCADE ON UPDATE CASCADE`;
            }
            if (relatedPk) {
              body += `, CONSTRAINT ${this.ctx.wrap(relatedFkName)} FOREIGN KEY (${wInvCol}) REFERENCES ${this.ctx.wrapTable(relatedTable)}(${this.ctx.wrap(relatedPk)}) ON DELETE CASCADE ON UPDATE CASCADE`;
            }
          }
          let ddl = `CREATE TABLE IF NOT EXISTS ${wJoinTable} (${body})`;
          if (this.ctx.isMySqlFamily()) ddl += " ENGINE=InnoDB";
          if (!(await this.runJoinTableDdl(driver, ddl, `Failed to create join table ${joinTableName}`))) continue;
        }

        // 3. Add the owning-side FK (ALTER-capable dialects only).
        if (
          canAlterFk &&
          ownerPk &&
          driver &&
          !(await driver.hasForeignKey(joinTableName, ownerFkName))
        ) {
          const ddl = `ALTER TABLE ${this.ctx.wrapTable(joinTableName)} ADD CONSTRAINT ${ownerFkName} FOREIGN KEY (${this.ctx.wrap(joinColumn)}) REFERENCES ${this.ctx.wrapTable(ownerTable)}(${this.ctx.wrap(ownerPk)}) ON DELETE CASCADE ON UPDATE CASCADE`;
          await this.runJoinTableDdl(driver, ddl, `Failed to add foreign key ${ownerFkName} to join table ${joinTableName}`);
        }

        // 4. Add the inverse-side FK (ALTER-capable dialects only).
        if (
          canAlterFk &&
          relatedPk &&
          driver &&
          !(await driver.hasForeignKey(joinTableName, relatedFkName))
        ) {
          const ddl = `ALTER TABLE ${this.ctx.wrapTable(joinTableName)} ADD CONSTRAINT ${relatedFkName} FOREIGN KEY (${this.ctx.wrap(inverseJoinColumn)}) REFERENCES ${this.ctx.wrapTable(relatedTable)}(${this.ctx.wrap(relatedPk)}) ON DELETE CASCADE ON UPDATE CASCADE`;
          await this.runJoinTableDdl(driver, ddl, `Failed to add foreign key ${relatedFkName} to join table ${joinTableName}`);
        }
      }
    }
  }

  /** Runs a join table's statement under the active policy. False when it failed and boot goes on. */
  private async runJoinTableDdl(
    driver: ISqlDriver | undefined,
    ddl: string,
    failure: string,
  ): Promise<boolean> {
    try {
      this.logDdl(`[sync] ${ddl}`, this.activePolicy);
      await driver?.executeRaw(ddl);
      return true;
    } catch (err) {
      this.handleDdlError(err, failure, this.activePolicy);
      return false;
    }
  }

  // ── Pinned schemas (`@Entity({ schema })`) ─────────────────────────────

  /**
   * The schema an entity is pinned to (`@Entity({ schema })`, or
   * `@NonTenantEntity()` under a schema-based tenant strategy), or undefined.
   * Guarded for partial ctx mocks that predate the accessor.
   */
  private resolvePinnedSchema(entity: ClazzType<any>): string | undefined {
    if (typeof this.ctx.resolveEntitySchema !== "function") return undefined;
    return this.ctx.resolveEntitySchema(entity);
  }

  /** Records a pinned table on the EntityManager so `wrapTable()` qualifies it. */
  private pinTable(tableName: string, schema: string): void {
    if (typeof this.ctx.pinTableSchema === "function") {
      this.ctx.pinTableSchema(tableName, schema);
    }
  }

  /**
   * Pins the join tables of `entity`'s owning-side ManyToMany relations to
   * its schema — the same set `registerManyToManyJoinTables()` creates there.
   */
  private pinJoinTables(entity: ClazzType<any>, schema: string): void {
    const m2mMeta = (Reflect.getMetadata(MANY_TO_MANY_TOKEN, entity) ??
      []) as ManyToManyMetadata<any>[];
    for (const rel of m2mMeta) {
      if (rel.joinTable?.name) {
        this.pinTable(rel.joinTable.name, schema);
      }
    }
  }

  /**
   * Schema an entity's table lives in for DDL: the pinned schema or, on
   * PostgreSQL, the connection default. Undefined on dialects without
   * schemas, so callers can pass it straight to `addForeignKey()`.
   */
  private effectiveSchema(entity: ClazzType<any>): string | undefined {
    if (typeof this.ctx.isPostgres !== "function" || !this.ctx.isPostgres()) {
      return undefined;
    }
    const pinned = this.resolvePinnedSchema(entity);
    if (pinned) return pinned;
    const defaultSchema =
      typeof this.ctx.getSchema === "function" ? this.ctx.getSchema() : undefined;
    return defaultSchema ?? "public";
  }

  /**
   * The driver to run DDL for `schema` through: the connection's own driver
   * when `schema` is its default (or the dialect has no schemas), otherwise
   * a `withSchema()` view of it. Views are cached per schema and discarded
   * when the base driver changes (reconnect).
   */
  private driverFor(schema: string | undefined): ISqlDriver | undefined {
    const base = this.ctx.getDriver();
    if (!base || !schema) return base;
    if (this.schemaDriverBase !== base) {
      this.schemaDriverBase = base;
      this.schemaDrivers.clear();
    }
    const baseSchema = (base as { getSchema?: () => string }).getSchema?.();
    if (schema === baseSchema || typeof base.withSchema !== "function") {
      return base;
    }
    let view = this.schemaDrivers.get(schema);
    if (!view) {
      view = base.withSchema(schema);
      this.schemaDrivers.set(schema, view);
    }
    return view;
  }

  /** `driverFor()` keyed by the entity's effective schema. */
  private driverForEntity(entity: ClazzType<any>): ISqlDriver | undefined {
    return this.driverFor(this.effectiveSchema(entity));
  }

  /** `driver.addForeignKeyColumns()`, which a custom driver may lack. */
  private addCompositeForeignKeyThrough(
    driver: ISqlDriver,
    ...args: Parameters<NonNullable<ISqlDriver["addForeignKeyColumns"]>>
  ): Promise<unknown> {
    if (typeof driver.addForeignKeyColumns !== "function") {
      throw new OrmError(
        OrmErrorCode.UNSUPPORTED_OPERATION,
        `The driver does not implement addForeignKeyColumns(), which a foreign key over several columns needs.`,
      );
    }
    return driver.addForeignKeyColumns(...args);
  }

  /**
   * `driver.addForeignKey()` with the trailing arguments appended only when
   * they carry something: the referenced table's schema (PostgreSQL) and the
   * relation's `onDelete` / `onUpdate`. A relation declaring neither on a
   * schema-less dialect keeps the five-argument call, so custom drivers see
   * no new trailing `undefined`.
   */
  private addForeignKeyThrough(
    driver: ISqlDriver,
    tableName: string,
    columnName: string,
    foreignTableName: string,
    foreignColumnName: string,
    constraintName: string,
    foreignTableSchema: string | undefined,
    actions: ForeignKeyActions = {},
  ): Promise<unknown> {
    const args: Parameters<ISqlDriver["addForeignKey"]> = [
      tableName,
      columnName,
      foreignTableName,
      foreignColumnName,
      constraintName,
    ];
    const hasActions =
      actions.onDelete !== undefined || actions.onUpdate !== undefined;
    if (foreignTableSchema !== undefined || hasActions) {
      args.push(foreignTableSchema);
    }
    if (hasActions) {
      args.push({ onDelete: actions.onDelete, onUpdate: actions.onUpdate });
    }
    return driver.addForeignKey(...args);
  }

  /**
   * Throws for an `onDelete` / `onUpdate` outside the SQL actions. The value
   * is spliced into DDL, and an unknown one is a mistake in the entity rather
   * than a failing statement, so it is checked before any DDL runs and is
   * not downgraded by `continueOnError` — on SQLite it would otherwise
   * surface as a CREATE TABLE failure, on the other dialects as a missing
   * constraint.
   */
  private assertRelationActions(entity: ClazzType<any>): void {
    const relations = [
      ...this.resolver.resolveManyToOneMetadata(entity),
      ...this.resolver.resolveOneToOneMetadata(entity),
    ];
    for (const rel of relations) {
      referentialActionClause("ON DELETE", rel.option?.onDelete);
      referentialActionClause("ON UPDATE", rel.option?.onUpdate);
    }
  }

  /**
   * Throws for a column type that is neither built in nor registered with
   * `ColumnTypeRegistry`, and for precision or scale on a `double`. Like {@link assertRelationActions}, it is a
   * mistake in the entity rather than a failing statement, so it is checked
   * before the entity's DDL and is not downgraded by `continueOnError`.
   */
  private assertColumnTypes(entity: ClazzType<any>): void {
    const metadata = this.resolver.resolveEntityMetadata(entity);
    if (!metadata) return;
    const table = metadata.name ?? entity.name;
    for (const col of metadata.columns) {
      const where = `${table}.${col.name}`;
      assertColumnType(col.options?.type ?? "varchar", where);
      if (col.options) assertNumericOptions(col.options, where);
      if (col.options?.arrayElementType) {
        assertColumnType(col.options.arrayElementType, where);
      }
    }
    for (const computed of collectTableComputedColumns(entity)) {
      if (computed.options.type) {
        assertColumnType(computed.options.type, `${table}.${computed.name}`);
      }
    }
  }

  /**
   * The foreign key of a `@ManyToOne` / owning `@OneToOne`, with the
   * relation's `onDelete` / `onUpdate`.
   *
   * The DDL is subject to the policy like any other statement: a declared
   * action can be refused where NO ACTION was not — MySQL rejects
   * `SET NULL` on a NOT NULL column when the constraint is created. An
   * unknown action never gets here ({@link assertRelationActions}).
   */
  private async addRelationForeignKey(
    driver: ISqlDriver,
    tableName: string,
    columnName: string,
    foreignTableName: string,
    foreignColumnName: string,
    constraintName: string,
    foreignTableSchema: string | undefined,
    actions: ForeignKeyActions,
  ): Promise<void> {
    try {
      await this.addForeignKeyThrough(
        driver,
        tableName,
        columnName,
        foreignTableName,
        foreignColumnName,
        constraintName,
        foreignTableSchema,
        actions,
      );
    } catch (err) {
      this.handleDdlError(
        err,
        `Could not create foreign key ${constraintName} on ${tableName}(${columnName})`,
        this.activePolicy,
      );
    }
  }

  /**
   * `CREATE SCHEMA IF NOT EXISTS` for a schema an entity is pinned to, so the
   * pinned CREATE TABLE has somewhere to land. Mirrors the default-schema
   * bootstrap at the top of registerEntities(); a CREATE, so "safe" mode
   * applies it too.
   */
  private async ensurePinnedSchema(
    schema: string,
    policy: SynchronizePolicy,
  ): Promise<void> {
    const pgDriver = this.ctx.getDriver() as PostgresDriver | undefined;
    if (!pgDriver || typeof pgDriver.hasSchema !== "function") return;
    try {
      const rows = await pgDriver.hasSchema(schema);
      if (!rows || rows.length === 0) {
        this.logDdl(`[sync] CREATE SCHEMA IF NOT EXISTS ${schema}`, policy);
        await pgDriver.createSchema(schema);
      }
    } catch (err) {
      this.handleDdlError(err, `Failed to create schema ${schema}`, policy);
    }
  }

  /**
   * Whether the active driver can add FK constraints after table creation.
   * SQLite cannot (`supportsAlterAddForeignKey: false`) — its FKs are embedded
   * inline at CREATE TABLE time instead, and the ALTER-based FK passes are
   * skipped. Defaults to true when the driver does not report capabilities.
   */
  private driverSupportsAlterAddFk(): boolean {
    const driver = this.ctx.getDriver();
    return driver?.getCapabilities?.().supportsAlterAddForeignKey ?? true;
  }

  /**
   * The ManyToOne and OneToOne relations whose join columns live on
   * `TargetEntity`'s table, each with the class that declares it. A JOINED
   * child's table holds only the relations the child declares — the root's
   * join columns are on the root's table. A SINGLE_TABLE root's table also
   * holds every child's (`shared`: nullable whatever the relation says, since
   * a row of one subtype leaves the others' join columns empty).
   */
  private tableRelations(TargetEntity: ClazzType<any>) {
    return collectTableRelations(TargetEntity, this.resolver);
  }

  /**
   * Adds the join columns the table still lacks, for the indexes and foreign
   * keys that name them: safe mode does not rename a column, and the diff
   * lists a renamed one as nothing to add. Each has the type of the column it
   * references (#284).
   */
  async registerJoinColumns(TargetEntity: ClazzType<any>, tableName: string) {
    const driver = this.driverForEntity(TargetEntity);
    if (!driver) return;
    const { manyToOnes, oneToOnes } = this.tableRelations(TargetEntity);
    const relations = [
      ...manyToOnes.map(({ relation }) => ({
        relation,
        target: relation.getMappingEntity(),
        references: relation.references,
      })),
      ...oneToOnes.map(({ relation }) => ({
        relation,
        target: relation.getRelatedEntity(),
        references: undefined,
      })),
    ];
    for (const { relation, target, references } of relations) {
      const { joinColumn, option } = relation;
      if (!joinColumn || option?.createForeignKeyConstraints === false) continue;
      // registerForeignKeys() reports a relation without a target.
      const columns = target && getScannerInstance(EntityScanner).scan(target)?.columns;
      if (!columns) continue;
      const held = isCompositeJoin(relation)
        ? (joinColumnPairsIn(relationJoinColumns(relation), columns) ?? [])
        : [{ joinColumn, referenced: joinColumnSource(columns, references) }];
      for (const { joinColumn: name, referenced } of held) {
        if (await driver.hasColumn(tableName, name)) continue;
        await driver.addColumn(tableName, name, this.columnSqlType(referenced) + " NULL");
      }
    }
  }

  /**
   * Collects the FK definitions that `registerForeignKeys()` would create via
   * ALTER TABLE, in a form that can be embedded inline into CREATE TABLE for
   * dialects without ALTER ADD FOREIGN KEY support (SQLite).
   *
   * Also returns join columns that are not declared as entity columns
   * (`extraColumns`) so they can be created together with the table:
   * `registerJoinColumns()` could add them afterwards, also on SQLite, but the
   * FK clause referencing them must exist at CREATE time.
   *
   * Relations with a missing joinColumn are skipped here without error;
   * `registerForeignKeys()` still runs afterwards and raises the proper
   * validation error for that case.
   */
  private collectInlineForeignKeys(
    TargetEntity: ClazzType<any>,
    tableName: string,
    columns: Array<{ name?: string; propertyKey?: string }>,
  ): { foreignKeys: CreateTableForeignKey[]; extraColumns: any[] } {
    return collectTableForeignKeys(TargetEntity, tableName, columns, {
      resolver: this.resolver,
      namingStrategy: this.namingStrategy,
      tableNameOf: (entity) => this.ctx.getNameStrategy(entity),
      dialect: this.dialect(),
    });
  }

  async registerForeignKeys(TargetEntity: ClazzType<any>, tableName: string) {
    // Fetch the entity scanner.
    const entityScanner = getScannerInstance(EntityScanner);
    const driver = this.driverForEntity(TargetEntity);
    const canAlterFk = this.driverSupportsAlterAddFk();

    // The relations whose join columns this table holds.
    const { manyToOnes, oneToOnes } = this.tableRelations(TargetEntity);
    const manyToOneItems = manyToOnes.map((r) => r.relation);

    const isValidManyToOne = manyToOneItems.length > 0;

    // If any ManyToOne relation exists, create the foreign keys.
    if (isValidManyToOne) {
      for (const manyToOneItem of manyToOneItems) {
        // Skip FK creation when createForeignKeyConstraints is false.
        if (manyToOneItem.option?.createForeignKeyConstraints === false) continue;

        if (isCompositeJoin(manyToOneItem)) {
          await this.registerCompositeForeignKey(
            driver,
            tableName,
            manyToOneItem,
            manyToOneItem.getMappingEntity() as ClazzType<any>,
            canAlterFk,
          );
          continue;
        }

        const { joinColumn } = manyToOneItem;

        // Fetch the target entity of the mapping.
        const mappingEntity = manyToOneItem.getMappingEntity();
        if (!mappingEntity) {
          throw new EntityNotFound(mappingEntity);
        }
        // Search for metadata.
        const mappingTableMetadata = entityScanner.scan(mappingEntity);
        if (!mappingTableMetadata) {
          throw new EntityMetadataNotFoundError(mappingEntity.name);
        }

        if (!joinColumn) {
          throw new InvalidQueryError(
            "JoinColumn does not exist.",
            "Declare the FK column on the relation — decorator: add @RelationColumn({ name: 'target_id' }) under @ManyToOne(() => Target, (t) => t.inverse); code-first: t.manyToOne(() => Target, { joinColumn: 'target_id' }) in defineEntity(), or the relations block of an EntitySchema.",
          );
        }

        // Reference the given column when `references` is provided, otherwise the target PK.
        const mappingTablePrimaryKey = manyToOneItem.references
          ? manyToOneItem.references
          : mappingTableMetadata.columns.find((e: any) => e.options?.primary)
              ?.name;

        if (!mappingTablePrimaryKey) {
          throw new PrimaryKeyNotFoundError(mappingEntity.name);
        }

        const mappingTableName =
          mappingTableMetadata.name || this.ctx.getNameStrategy(mappingEntity);

        // Dialects without ALTER ADD FOREIGN KEY (SQLite) get their FKs
        // embedded inline at CREATE TABLE time — skip the ALTER-based pass.
        if (!canAlterFk) continue;

        // The NamingStrategy name is both checked for existence AND passed to
        // addForeignKey — a custom strategy previously only affected the
        // check while the DDL fell back to the hash-based name (#411).
        const m2oFkName = this.namingStrategy.foreignKeyName(
          tableName,
          joinColumn,
          mappingTableName,
        );
        if (driver) {
          const fkExists = await driver.hasForeignKey(tableName, m2oFkName);
          if (fkExists) continue;
        }

        if (driver) {
          await this.addRelationForeignKey(
            driver,
            // Current table name
            tableName,
            // Current table's column name
            joinColumn,
            // Target table name
            mappingTableName,
            // Target table's primary key
            mappingTablePrimaryKey,
            m2oFkName,
            // Schema the referenced table lives in (pinned or default) — a
            // cross-schema FK must spell it out.
            this.effectiveSchema(mappingEntity),
            manyToOneItem.option ?? {},
          );
        }
      }
    }

    // Create FKs for the owning side of each OneToOne relation (the side with joinColumn).
    for (const oneToOneItem of oneToOnes.map((r) => r.relation)) {
      const { joinColumn } = oneToOneItem;
      if (!joinColumn) continue; // Inverse side has no FK.
      // Skip FK creation when createForeignKeyConstraints is false, mirroring
      // the ManyToOne path above and SchemaGenerator.getForeignKeys().
      if (oneToOneItem.option?.createForeignKeyConstraints === false) continue;

      if (isCompositeJoin(oneToOneItem)) {
        await this.registerCompositeForeignKey(
          driver,
          tableName,
          oneToOneItem,
          oneToOneItem.getRelatedEntity() as ClazzType<any>,
          canAlterFk,
        );
        continue;
      }

      const RelatedEntity = oneToOneItem.getRelatedEntity();
      if (!RelatedEntity) {
        throw new EntityNotFound(RelatedEntity);
      }

      const relatedMetadata = entityScanner.scan(RelatedEntity);
      if (!relatedMetadata) {
        throw new EntityMetadataNotFoundError(RelatedEntity.name);
      }

      const relatedPrimaryKey = relatedMetadata.columns.find(
        (e: any) => e.options?.primary,
      )?.name;

      if (!relatedPrimaryKey) {
        throw new PrimaryKeyNotFoundError(RelatedEntity.name);
      }

      // Same as the ManyToOne path: inline-FK dialects skip the ALTER pass.
      if (!canAlterFk) continue;

      const relatedTableName =
        relatedMetadata.name || this.ctx.getNameStrategy(RelatedEntity);

      // Same as the ManyToOne path: check and create under the SAME
      // NamingStrategy-derived constraint name (#411).
      const o2oFkName = this.namingStrategy.foreignKeyName(
        tableName,
        joinColumn,
        relatedTableName,
      );
      if (driver) {
        const fkExists = await driver.hasForeignKey(tableName, o2oFkName);
        if (fkExists) continue;
      }

      if (driver) {
        await this.addRelationForeignKey(
          driver,
          tableName,
          joinColumn,
          relatedTableName,
          relatedPrimaryKey,
          o2oFkName,
          this.effectiveSchema(RelatedEntity),
          oneToOneItem.option ?? {},
        );
      }
    }
  }

  /**
   * The foreign key of a relation whose key spans several columns: one
   * constraint over all of them. A dialect that declares foreign keys in
   * CREATE TABLE (SQLite) has it already.
   */
  private async registerCompositeForeignKey(
    driver: ISqlDriver | undefined,
    tableName: string,
    rel: ManyToOneMetadata<any> | OneToOneMetadata<any>,
    RelatedEntity: ClazzType<any>,
    canAlterFk: boolean,
  ): Promise<void> {
    if (!RelatedEntity) throw new EntityNotFound(RelatedEntity);
    const relatedMetadata = getScannerInstance(EntityScanner).scan(RelatedEntity);
    if (!relatedMetadata) throw new EntityMetadataNotFoundError(RelatedEntity.name);
    // A column the target lacks is reported by the relation graph check.
    const pairs = joinColumnPairsIn(relationJoinColumns(rel), relatedMetadata.columns);
    if (!pairs || !driver) return;

    if (!canAlterFk) return;

    const relatedTableName = relatedMetadata.name || this.ctx.getNameStrategy(RelatedEntity);
    const keyPairs = pairsInKeyOrder(pairs, relatedMetadata.columns);
    const columnNames = keyPairs.map((pair) => pair.joinColumn);
    const referencedColumns = keyPairs.map((pair) => pair.referenced.name);
    // The naming strategy names a key by one column; a key over several
    // passes their names joined, as the DDL generators do.
    const constraintName = this.namingStrategy.foreignKeyName(
      tableName,
      columnNames.join("_"),
      relatedTableName,
    );
    if (await driver.hasForeignKey(tableName, constraintName)) return;

    const actions: ForeignKeyActions = {
      onDelete: rel.option?.onDelete,
      onUpdate: rel.option?.onUpdate,
    };
    try {
      await this.addCompositeForeignKeyThrough(
        driver,
        tableName,
        columnNames,
        relatedTableName,
        referencedColumns,
        constraintName,
        this.effectiveSchema(RelatedEntity),
        actions,
      );
    } catch (err) {
      this.handleDdlError(
        err,
        `Could not create foreign key ${constraintName} on ${tableName}(${columnNames.join(", ")})`,
        this.activePolicy,
      );
    }
  }

  /**
   * Creates indexes.
   * Resolves property keys to actual DB column names (#176).
   */
  async registerIndex(TargetEntity: ClazzType<any>, tableName: string) {
    const indexer = tableSingleIndexes(TargetEntity);
    if (indexer.length > 0) {
      const driver = this.driverForEntity(TargetEntity);
      // Build property-to-column name map to resolve @Index() property keys
      // (#176), including @RelationColumn FK shadow properties and relation
      // names, so an index on e.g. `workspaceId` or `workspace` targets the
      // real `workspace_id` column.
      const columns = (Reflect.getMetadata(
        COLUMN_TOKEN,
        TargetEntity.prototype,
      ) ?? []) as ColumnMetadata[];
      // ctx may be a partial mock in unit tests, so guard the resolver access.
      const propColMap = buildKeyColumnMap(
        { target: TargetEntity, columns },
        typeof this.ctx.getResolver === "function"
          ? this.ctx.getResolver()
          : undefined,
      );

      const existing = await this.existingIndexes(driver, tableName);
      for (const index of indexer) {
        // index.name is the property key; resolve to actual DB column name
        const columnName = propColMap.get(index.name) ?? index.name;
        const indexName = fitGeneratedIndexName(
          this.namingStrategy.indexName(tableName, columnName),
          this.dialect(),
        );

        if (!existing.has(indexName)) {
          try {
            await driver?.addIndex(tableName, columnName, indexName);
            existing.add(indexName);
          } catch (err) {
            // Same schema-drift tolerance as registerUniqueIndexes /
            // registerFullTextIndexes: a missing column is a deployment
            // problem to surface, not a reason to abort boot.
            this.handleDdlError(
              err,
              `Could not create index ${indexName} on ${tableName}(${columnName})`,
              this.activePolicy,
            );
          }
        }
      }
    }
  }

  /**
   * Creates FULLTEXT (MySQL) / GIN + to_tsvector (PostgreSQL) indexes
   * declared via the class-level @FullTextIndex decorator. SQLite is
   * skipped because the dialect has no equivalent index family.
   *
   * Idempotent: existing indexes (matched by name) are left alone, so
   * the pass is safe to re-run on every startup. The DDL itself is
   * produced by SchemaGenerator so the synchronize and migration
   * code paths stay in lockstep.
   */
  /**
   * Creates class-level composite indexes (`@Index([...])`, or the
   * `indexes` option of `defineEntity` / `EntitySchema`).
   *
   * Only single-column `@Index()` and composite *unique* indexes used to be
   * applied at synchronize time, so a multi-column `@Index([...])` existed in
   * generated migrations but never in a synchronized database.
   *
   * Idempotent: an index whose name already exists is left alone. The DDL
   * comes from SchemaGenerator so synchronize and migrations stay in lockstep.
   */
  async registerCompositeIndexes(
    TargetEntity: ClazzType<any>,
    tableName: string,
  ) {
    if (tableCompositeIndexes(TargetEntity).length === 0) return;

    const driver = this.driverForEntity(TargetEntity);
    if (!driver) return;

    const generator = new SchemaGenerator({
      dialect: this.ctx.getDialect(),
      schema: this.ctx.getSchema(),
      namingStrategy: this.namingStrategy,
    });

    const existing = await this.existingIndexes(driver, tableName);
    for (const def of generator.generateCompositeIndexDefs(TargetEntity)) {
      if (existing.has(def.name)) continue;
      this.logDdl(`[sync] ${def.ddl}`, this.activePolicy);
      try {
        await driver.executeRaw(def.ddl);
        existing.add(def.name);
      } catch (err) {
        this.handleDdlError(
          err,
          `Could not create composite index ${def.name} on ${tableName}`,
          this.activePolicy,
        );
      }
    }
  }

  async registerFullTextIndexes(
    TargetEntity: ClazzType<any>,
    tableName: string,
  ) {
    if (this.ctx.getDialect() === "sqlite") return;
    if (tableFullTextIndexes(TargetEntity).length === 0) return;

    const driver = this.driverForEntity(TargetEntity);
    if (!driver) return;

    const generator = new SchemaGenerator({
      dialect: this.ctx.getDialect(),
      schema: this.ctx.getSchema(),
      namingStrategy: this.namingStrategy,
    });
    const defs = generator.generateFullTextIndexDefs(TargetEntity);

    const existing = await this.existingIndexes(driver, tableName);
    for (const def of defs) {
      if (existing.has(def.name)) continue;
      this.logDdl(`[sync] ${def.ddl}`, this.activePolicy);
      try {
        await driver.executeRaw(def.ddl);
        existing.add(def.name);
      } catch (err) {
        this.handleDdlError(
          err,
          `Could not create full-text index ${def.name} on ${tableName}`,
          this.activePolicy,
        );
      }
    }
  }

  /**
   * Creates the JSON path indexes declared with `@JsonIndex` (PostgreSQL),
   * the expression indexes a generated migration writes for the same entity.
   *
   * MySQL / MariaDB index a JSON path only through a generated column the
   * table declares, so nothing is created there and a warning names the
   * index once per boot. SQLite has no such index and stays silent.
   */
  async registerJsonIndexes(TargetEntity: ClazzType<any>, tableName: string) {
    const declared = tableJsonIndexes(TargetEntity);
    if (declared.length === 0) return;

    const dialect = this.ctx.getDialect();
    if (dialect !== "postgres") {
      if (dialect !== "mysql") return;
      for (const index of declared) {
        const key = `${tableName}.${String(index.propertyKey)}`;
        if (this.warnedJsonIndexes.has(key)) continue;
        this.warnedJsonIndexes.add(key);
        this.logger.warn(
          `[sync] @JsonIndex on ${TargetEntity.name}.${String(index.propertyKey)} creates no index on MySQL / MariaDB: a JSON path index there needs a generated column on the table. Declare the generated column and index it instead.`,
        );
      }
      return;
    }

    const driver = this.driverForEntity(TargetEntity);
    if (!driver) return;

    const generator = new SchemaGenerator({
      dialect,
      schema: this.ctx.getSchema(),
      namingStrategy: this.namingStrategy,
    });
    const existing = await this.existingIndexes(driver, tableName);
    for (const def of generator.generateJsonIndexDefs(TargetEntity)) {
      if (existing.has(def.name)) continue;
      this.logDdl(`[sync] ${def.ddl}`, this.activePolicy);
      try {
        await driver.executeRaw(def.ddl);
        existing.add(def.name);
      } catch (err) {
        this.handleDdlError(
          err,
          `Could not create JSON index ${def.name} on ${tableName}`,
          this.activePolicy,
        );
      }
    }
  }

  /** The connection's dialect; ctx may be a partial mock in unit tests. */
  private dialect(): SchemaDialect {
    return typeof this.ctx.getDialect === "function" ? this.ctx.getDialect() : "sqlite";
  }

  /**
   * The indexes `tableName` has, by name, for the index passes to skip the
   * ones already there. Names are compared the way the catalog stores them
   * (see {@link catalogName}): PostgreSQL keeps a name longer than 63 bytes
   * cut short, so comparing the declared name as written missed it, and the
   * next boot created the index again — "already exists" where the statement
   * has no IF NOT EXISTS.
   *
   * MySQL reports `Key_name`, PostgreSQL `Field` (aliased from indexname) and
   * SQLite's PRAGMA index_list `name`.
   */
  private async existingIndexes(
    driver: ISqlDriver | undefined,
    tableName: string,
  ): Promise<{ has(name: string): boolean; add(name: string): void }> {
    const dialect = this.dialect();
    const names = new Set<string>();
    for (const idx of ((await driver?.getIndexes(tableName)) ?? []) as any[]) {
      const name = idx["Key_name"] ?? idx["Field"] ?? idx["name"];
      if (typeof name === "string") names.add(catalogName(name, dialect));
    }
    return {
      has: (name) => names.has(catalogName(name, dialect)),
      add: (name) => {
        names.add(catalogName(name, dialect));
      },
    };
  }
}
