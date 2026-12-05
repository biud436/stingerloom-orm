# Stingerloom ORM - Project Context

## Project Overview

A TypeScript ORM that supports PostgreSQL, MySQL, and SQLite. It supports multi-tenancy through a **layered metadata system** modeled on Docker OverlayFS.

- **Package:** `@stingerloom/orm` (v4.0.0)
- **Package manager:** pnpm
- **npm:** https://www.npmjs.com/package/@stingerloom/orm
- **Entry points:** `dist/index.js` (CJS) / `dist/esm/index.js` (ESM) / `dist/index.d.ts`
- **Subpath:** `@stingerloom/orm/nestjs`
- **CLI:** `stingerloom` (migrations, introspection)

---

## Directory Structure

```
/
├── src/
│   ├── core/                   # EntityManager, BaseRepository, SelectQueryBuilder,
│   │   │                       # RawQueryBuilder, SchemaRegistrar, QueryTracker,
│   │   │                       # CascadeHandler, RelationLoader, ResultTransformer
│   │   ├── generators/         # SchemaGenerator, SchemaDiff, SchemaDiffMigrationGenerator,
│   │   │                       # NamingStrategy, SnakeNamingStrategy
│   │   ├── deserializer/       # ClassTransformerDeserializer, DeserializerRegistry
│   │   └── plugin/             # StingerloomPlugin, WriteBuffer (Unit of Work)
│   ├── decorators/             # @Entity, @Column, @ComputedColumn, @ManyToOne, @OneToMany,
│   │                           # @ManyToMany, @OneToOne, @Index, @UniqueIndex, @FullTextIndex,
│   │                           # @Version, @CreateTimestamp, @UpdateTimestamp, @DeletedAt,
│   │                           # @InjectRepository, @InjectEntityManager, @Transactional,
│   │                           # @Hooks, @Validation, @PrimaryColumn, @PrimaryGeneratedColumn
│   ├── dialects/
│   │   ├── mysql/              # MySqlDriver, MySqlConnector, MySqlDataSource, MySqlTenantMigrationRunner
│   │   ├── postgres/           # PostgresDriver, PostgresConnector, PostgresDataSource, PostgresTenantMigrationRunner
│   │   ├── sqlite/             # SqliteDriver, SqliteConnector, SqliteDataSource, SqliteTenantMigrationRunner
│   │   ├── SqlDriver.ts        # ISqlDriver interface
│   │   ├── FindOption.ts       # Query option interfaces
│   │   ├── TransactionSessionManager.ts
│   │   ├── ReplicationRouter.ts
│   │   └── ConnectionLeakDetector.ts
│   ├── metadata/               # LayeredMetadataStore, MetadataLayer, MetadataContext,
│   │                           # MultiTenantMetadataManager (AsyncLocalStorage-based)
│   ├── scanner/                # EntityScanner, ColumnScanner, ManyToOneScanner, etc. (TypeDI @Service)
│   ├── migration/              # MigrationRunner, Migration, MigrationCli, cli-entry
│   ├── seeding/                # Seeder, SeederRunner
│   ├── introspection/          # IntrospectionGenerator, EntityCodeBuilder, TypeMapper
│   ├── schema/                 # defineEntity code-first builder (t field builder, InferEntity),
│   │                           # EntitySchema (decorator-free entity definitions)
│   ├── integration/
│   │   └── nestjs/             # StingerloomOrmModule, @InjectRepository, @InjectEntityManager
│   ├── types/                  # ColumnType, CascadeType, ReferentialAction, DeepPartial, etc.
│   ├── utils/                  # Logger, ReflectManager, uuid-v7, camelToSnakeCase, etc.
│   └── errors/                 # OrmError, OrmErrorCode + 16 custom error classes
├── __tests__/
│   ├── unit/                   # 375 unit test files (7,115 tests)
│   └── integration/            # 340 integration test files (216 in sqlite/; requires INTEGRATION_TEST=true)
├── examples/
│   ├── nestjs-cats/            # Basic NestJS example (CRUD, EntitySubscriber, cursor pagination)
│   ├── nestjs-blog/            # NestJS blog example (M2M, soft delete, upsert, 57 e2e tests)
│   ├── nestjs-linear-clone/    # Linear/Jira-style issue tracker (recursive CTE, window functions, SKIP LOCKED queue)
│   ├── nestjs-multitenant/     # NestJS multi-tenancy example (PostgreSQL schema isolation)
│   ├── nestjs-todo/            # Minimal NestJS CRUD example
│   ├── nestjs-todo-sqlite/     # NestJS SQLite example
│   └── vanilla-todo-sqlite/    # Non-NestJS code-first script example (defineEntity, SQLite in-memory)
├── mcp/                        # MCP server (direct MySQL/PostgreSQL access)
├── docs/                       # English docs (53 files)
│   └── ko/                     # Korean docs (53 files)
├── .claude/agents/             # Specialist agent definitions (5)
├── dist/                       # Build output (gitignored)
├── package.json
├── tsconfig.json               # CJS build
├── tsconfig.esm.json           # ESM build
└── jest.config.js
```

---

## Core Architecture

### 1. Layered Metadata System (Multi-tenancy)

The same idea as Docker OverlayFS:
- **Public Layer (lower):** the base schema (contains every entity, read-only)
- **Tenant Layer (upper):** per-tenant modifications (Copy-on-Write)
- **Context Switching:** `MetadataContext.run(tenantId, callback)` (AsyncLocalStorage-based)
- **Fallback:** anything missing from the tenant layer is looked up in the Public Layer
- **Concurrency safety:** `resolveContext()` checks AsyncLocalStorage first, then falls back to instance state

Related files: `src/metadata/LayeredMetadataStore.ts`, `MetadataLayer.ts`, `MetadataContext.ts`, `MultiTenantMetadataManager.ts`

**Important:**
- Metadata must be isolated by layer, never held in a global singleton
- Do not use `setContext()` in production code (deprecated); use `MetadataContext.run()`
- `getAllInContext()` merges only the public layer and the target context's layer (other tenants' data stays isolated)

### 2. Driver/Dialect Abstraction

**Interface:** `src/dialects/SqlDriver.ts` (`ISqlDriver`)

Implemented drivers:
| Driver | Identifier quoting | PK generation | Schema support |
|---------|------------|---------|------------|
| MySQL | Backtick (`) | AUTO_INCREMENT | No |
| PostgreSQL | Double quote (") | SERIAL / RETURNING | Yes (schema.table) |
| SQLite | Double quote (") | INTEGER PRIMARY KEY | No |

A new driver must implement the full `ISqlDriver` interface.

**SQL injection prevention:**
- Always bind user input as parameters (use `sql-template-tag`)
- Wrap table and column names with `escapeIdentifier()`
- Escape every identifier with the driver's rules in DDL queries too

### 3. ColumnType Mapping

```typescript
type ColumnType = "varchar" | "int" | "number" | "float" | "double" | "bigint"
                | "boolean" | "datetime" | "timestamp" | "timestamptz" | "date"
                | "text" | "longtext" | "blob" | "char"
                | "json" | "jsonb" | "enum" | "array" | "uuid";
```

Each driver converts a `ColumnType` to its database type with `castType(type: ColumnType): string`.

### 4. Transaction Management

Every query is wrapped in a transaction automatically:
1. Create a `TransactionSessionManager`
2. Connect to the database
3. `START TRANSACTION` (MySQL) / `BEGIN` (PostgreSQL)
4. Run the query
5. `COMMIT`, or `ROLLBACK` on error

Related file: `src/dialects/TransactionSessionManager.ts`

### 5. Synchronize Modes

| Mode | CREATE | ADD | ALTER | DROP | RENAME |
|------|--------|-----|-------|------|--------|
| `true` | O | O | O | O | O |
| `"safe"` | O | O | X (summary warning; skipped statements logged when logDDL is on) | X (same) | X (same) |
| `"dry-run"` | Log only | Log only | Log only | Log only | Log only |
| `false` | X | X | X | X | X |

**The table is per column:** DROP means DROP COLUMN. synchronize never drops a table in any mode. `SchemaDiff.detectDroppedTables` is an option of the SchemaDiff API only, and neither synchronize nor `migrate:generate` turns it on.

**Option object form** (Issue #331): splits three concerns that the single value used to bundle together: *resilience / destructive-change safety / DDL visibility*.
```ts
synchronize: {
  mode: true | "safe" | "dry-run",
  continueOnError: boolean,        // false → abort boot when DDL fails (default: true)
  failOnDestructiveChange: boolean, // true → throw on DROP / narrowing ALTER (default: false)
  logDDL: boolean,                  // true → log every DDL statement at info (default: false)
}
```
- The single-value forms (`true`, `"safe"`, `"dry-run"`, `false`) stay backward-compatible and normalize to the defaults above
- Normalization: `normalizeSynchronizePolicy()` → `SynchronizePolicy` (single source of truth)
- Error codes: `OrmErrorCode.SCHEMA_SYNC_FAILED`, `SCHEMA_SYNC_DESTRUCTIVE_CHANGE`

Related files: `src/core/SchemaRegistrar.ts` (`applySchemaDiff()`, `handleDdlError()`, `assertDestructiveAllowed()`), `src/core/DatabaseClientOptions.ts` (`SynchronizeOption`, `normalizeSynchronizePolicy()`), `src/core/generators/SchemaDiff.ts`

### 6. NamingStrategy

A pluggable naming strategy:
- `NamingStrategy` interface: `tableName()`, `columnName()`, `joinColumnName()`
- `SnakeNamingStrategy`: converts camelCase to snake_case automatically
- `ResultTransformer` maps database column names back to entity property names
- Applies to every operation: SELECT, INSERT, UPDATE, DELETE, soft-delete, restore

Related files: `src/core/generators/NamingStrategy.ts`, `src/core/generators/SnakeNamingStrategy.ts`

### 7. Decorator Metadata System

```typescript
@Entity()                    // stores metadata under the ENTITY_TOKEN symbol
@Column(options)             // infers design:type, maps to a ColumnType
@ComputedColumn(expr)        // computed column
@PrimaryGeneratedColumn()    // auto-increment, "uuid" (UUIDv4), or "uuid-v7" (UUIDv7)
@PrimaryColumn()             // composite PK
@ManyToOne(() => Entity, (e) => e.inverse, { joinColumn: "fk_column" })
@OneToMany(() => Entity, { mappedBy: "owner" })
@ManyToMany(() => Entity)
@OneToOne(() => Entity)
@Index()
@UniqueIndex(["a", "b"])
@FullTextIndex(["body"])
@Version()                   // optimistic locking
@CreateTimestamp()           // sets the timestamp on INSERT
@UpdateTimestamp()           // sets the timestamp on INSERT/UPDATE
@DeletedAt()                 // soft delete
@BeforeInsert(), etc.        // lifecycle hooks (Before/After Insert·Update·Delete)
@NotNull() / @MaxLength(n), etc. // validation
@Transactional()             // transaction decorator
@InjectRepository(Entity)    // NestJS repository injection
@InjectEntityManager()       // NestJS EntityManager injection
```

Scanner chain: `EntityScanner` → `ColumnScanner` → `ManyToOneScanner` → `OneToManyScanner` → `ManyToManyScanner` → `OneToOneScanner` (TypeDI @Service)

### 8. Plugin System

```typescript
em.extend(myPlugin)  // register a dayjs-style plugin
```

- `StingerloomPlugin` interface + `PluginContext`
- Dependency and conflict validation, LIFO shutdown
- Built-in plugin: `bufferPlugin()` (WriteBuffer / Unit of Work)

---

## Development Workflow

### Build
```bash
pnpm build          # generate dist/ (CJS + ESM)
```

### Tests
```bash
pnpm test           # run the full Jest suite
npx jest --testPathPattern "<pattern>"      # run specific tests
```

### Docs
```bash
pnpm docs:dev       # VitePress dev server
pnpm docs:build     # production build
```

### Running Examples
```bash
pnpm build          # build first
cd examples/nestjs-cats
pnpm install
pnpm start          # start the NestJS server
```

---

## Test Layout

### Unit Tests (`__tests__/unit/`)
375 files, 7,115 tests (as of 2026-12-05, 0 failures)

### Integration Tests (`__tests__/integration/`)
340 files (as of 2026-12-05, requires `INTEGRATION_TEST=true`)
- MySQL/PostgreSQL dual-driver: `crud-basic`, `relations-one-to-many`, `soft-delete`, `aggregate`, `batch-operations`, `lifecycle-hooks`, `one-to-one`, `many-to-many`, `schema-generator`, `entity-subscriber`, `upsert`, `complex-queries`
- PostgreSQL only: `postgres-driver.test.ts`, `postgres-driver-ddl.test.ts`, `multi-tenancy-postgres.test.ts`
- MySQL only: `mysql-driver-ddl.test.ts`
- SQLite (in-memory): 216 files in `sqlite/`, 2,139 tests (crud, relations, DDL, transactions, soft-delete, batch, hooks, queries, etc.)
- `snake-naming-strategy.test.ts` — NamingStrategy integration tests

### e2e Tests (`examples/`)
- `examples/nestjs-cats/` — basic NestJS example (EntitySubscriber, cursor pagination)
- `examples/nestjs-blog/` — NestJS blog example (57 e2e tests, M2M, soft delete, upsert)
- `examples/nestjs-linear-clone/` — production-grade SQL patterns (recursive CTE, window functions, FOR UPDATE SKIP LOCKED, optimistic locking)
- `examples/nestjs-multitenant/` — PostgreSQL multi-tenancy example (TenantMigrationRunner)
- `examples/nestjs-todo/` — minimal NestJS CRUD example

---

## Key Dependencies

### Runtime (dependencies)
| Package | Purpose |
|-------|-----|
| `class-transformer` | Object serialization/deserialization |
| `sql-template-tag` | Building parameterized SQL queries |
| `typedi` | Dependency injection (scanner registration) |

### Peer (peerDependencies, all optional)
| Package | Purpose |
|-------|-----|
| `reflect-metadata` | Decorator metadata reflection |
| `mysql2` | MySQL driver |
| `pg` | PostgreSQL driver |
| `better-sqlite3` | SQLite driver |
| `@nestjs/common`, `@nestjs/core` | NestJS integration |
| `fast-glob` | Resolving entity glob patterns |

---

## Implementation Status

### Done (all)
- CRUD (Create, Read, Update, Delete)
- Relations: @ManyToOne, @OneToMany, @ManyToMany, @OneToOne
- Eager / Lazy loading
- Transactions (@Transactional, isolation levels, savepoints, deadlock retry)
- MySQL / PostgreSQL / SQLite drivers
- PostgreSQL ENUM types + ENUM value sync, schema-qualified identifiers
- NestJS integration (StingerloomOrmModule, @InjectRepository, @InjectEntityManager, multi-DB connectionName)
- Migration system + CLI (`npx stingerloom migrate:run|rollback|status|generate`)
- Connection pooling (PoolOptions), Connection Leak Detection
- Schema Generation (syncSchema/DDL) + Synchronize true/safe/dry-run modes
- Soft Delete (@DeletedAt), Cascade, Batch operations
- Validation decorators, lifecycle hooks
- Aggregate (count/sum/avg/min/max)
- SelectQueryBuilder (getMany/getPartialMany/getRawMany, JOIN/WHERE/GROUP BY/HAVING)
- RawQueryBuilder (CTE, Window Functions, Set Operations)
- Event system, EntitySubscriber pattern
- N+1 detection + slow query warnings (QueryTracker)
- Cursor-based pagination (findWithCursor)
- findAndCount() — atomic `[T[], count]` result
- Upsert (INSERT ON CONFLICT / ON DUPLICATE KEY)
- @UniqueIndex composite unique indexes, @FullTextIndex
- EXPLAIN queries (ExplainResult type)
- Query timeouts (per-query / connection-level)
- Read Replica (read/write splitting)
- Composite PK (@PrimaryColumn)
- Inheritance mapping STI/TPT/TPC (@Inheritance, @DiscriminatorColumn, @DiscriminatorValue, InheritanceResolver — PR #239, 4 docs pages EN/KO)
- Raw Query generics + Connection Retry
- Multi-tenancy layered metadata + AsyncLocalStorage concurrency safety
- TenantMigrationRunner (automatic provisioning based on PostgreSQL schemas)
- Migration generation from Schema Diff (SchemaDiff + SchemaDiffMigrationGenerator + column rename detection)
- Automatic DDL for ManyToMany join tables
- Multi-DB support (named connections)
- propagateShutdown() — resource cleanup lifecycle
- NamingStrategy (built-in SnakeNamingStrategy)
- UUID column type + UUIDv4 ("uuid") / UUIDv7 ("uuid-v7")
- Column transformers (@Column({ transformer }))
- Computed columns (@ComputedColumn)
- Plugin system (em.extend(), WriteBuffer/UoW)
- Seeding system (Seeder, SeederRunner)
- Introspection (generates entity classes from a database schema)
- EntitySchema (decorator-free entity definitions)
- defineEntity code-first builder (t field builder, InferEntity type inference, decorator-free lifecycle hooks)
- stream() streaming based on AsyncGenerator
- distinct, DISTINCT ON (PostgreSQL)
- validate() / validateArray() result validation hooks
- Dual CJS/ESM build
- English docs (53 pages) + Korean docs (53 pages)
- SQL injection audit completed for all drivers
- WriteBuffer first-level cache (a PK findOne skips the database on an Identity Map hit)
- 14 SelectQueryBuilder productivity methods (when, pipe, whereHas, whereInSubquery, applyScope, etc.)
- QueryDSL (qAlias) + Entity-aware JOIN + Relation-based auto-join
- tableFilter option for tenant provisioning
- Custom types for @CreateTimestamp / @UpdateTimestamp
- @RelationColumn decorator
- exists() / findByPK() / findByPKs() / findOneOrFail()
- batchUpsert / streamBatch
- NOWAIT / SKIP LOCKED locking
- Index hints (MySQL / PostgreSQL)
- assertTenantContext() tenant context warning
- Nested relation loading (dot paths and object form) + per-relation where / orderBy / take / skip / withDeleted / select
- Relation filters (some / none / every / is / isNot) + withCount relation counts
- find() result type inference (`FindResult` — select and relation select narrow the return type)
- defineRow() / em.query(shape) typed reads of unmapped tables
- createInsertBuilder (INSERT … SELECT, executeAndReturn) + query result cache
- Connection failure reporting (`onConnectionError`, `retry.onRetry`, `ORM_CONNECTION_LOST` / `ORM_TRANSACTION_OUTCOME_UNKNOWN`)
- Typed constraint violations (`UniqueConstraintViolationError`, `ForeignKeyViolationError`)
- `type: "decimal"` with `decimalMode`
- MigrationRunner / MigrationCli `"error"` listeners

### Current Stability (main during v4.0.0 prep, as of 2026-12-05)
- **Tests:** 0 failures — 7,115 unit + 2,139 SQLite integration (2026-12-05) + 777 on real PostgreSQL / 629 on real MariaDB (verified 2026-10-03; MySQL runs against the remote MariaDB at 192.168.35.227:3306) + 19 stress + temporal TZ matrix 88×4 zones
- **Examples:** 7 projects (nestjs-cats, nestjs-blog, nestjs-linear-clone, nestjs-multitenant, nestjs-todo, nestjs-todo-sqlite, vanilla-todo-sqlite) — every NestJS example is on NestJS 11, type check passes 7/7 (verified 2026-11-01; prisma-import-demo removed 2026-11-08)
- **Security:** SQL injection vulnerabilities fixed, all drivers audited
- **Isolation:** cross-tenant metadata leaks blocked, AsyncLocalStorage concurrency safety in place

---

## Team Roles

Agent definitions: `.claude/agents/*.md` (uses the Claude Code team system)

### dialect-engineer
- Implement and maintain the database drivers (MySQL, PostgreSQL, SQLite)
- Audit for and fix SQL injection
- Keep `ISqlDriver` compliance, verify parameter binding

### test-engineer
- Write unit/integration tests (`__tests__/`)
- Regression tests, edge-case coverage
- Keep the suite healthy (0 failures)

### arch-reviewer
- Review adherence to the layered metadata principles
- Audit AsyncLocalStorage concurrency safety
- Review performance, memory leaks, type safety

### docs-expert — **model: sonnet**
- Write production-quality docs (API reference, guides, tutorials)
- Verify that docs match the source
- English first, Korean localization

### example-tester
- Type-check the example projects (`tsc --noEmit`)
- Verify builds, maintain e2e tests
- Sync the examples when the ORM API changes

---

## Coding Conventions

- **Identifier escaping:** always use the driver's `wrapIdentifier()` or `escapeIdentifier()`
- **Parameter binding:** pass user values through `sql-template-tag` template literals
- **Metadata isolation:** no global state; access metadata only through layers
- **Concurrency safety:** use `MetadataContext.run()` instead of `setContext()` (production code)
- **TypeScript strict:** strict mode on, avoid `any`
- **Path alias:** `@/` → `src/` (tsconfig paths)

---

## Key Files

| File | Description |
|-----|-----|
| `src/index.ts` | Public API entry point of the package |
| `src/core/EntityManager.ts` | Entity manager (CRUD entry point) |
| `src/core/BaseRepository.ts` | Base repository pattern |
| `src/core/SelectQueryBuilder.ts` | DSL query builder (getMany/getPartialMany/getRawMany) |
| `src/core/RawQueryBuilder.ts` | SQL query builder (CTE, Window, Set Operations) |
| `src/core/SchemaRegistrar.ts` | Entity registration + applying the synchronize mode |
| `src/core/ResultTransformer.ts` | Result deserialization + NamingStrategy reverse mapping |
| `src/core/QueryTracker.ts` | N+1 detection + slow query tracking |
| `src/core/generators/SchemaGenerator.ts` | DDL generation |
| `src/core/generators/SchemaDiff.ts` | Schema comparison (migration generation) |
| `src/core/generators/NamingStrategy.ts` | NamingStrategy interface |
| `src/core/generators/SnakeNamingStrategy.ts` | camelCase → snake_case conversion |
| `src/core/plugin/StingerloomPlugin.ts` | Plugin system interface |
| `src/dialects/SqlDriver.ts` | ISqlDriver interface |
| `src/dialects/mysql/MySqlDriver.ts` | MySQL driver implementation |
| `src/dialects/postgres/PostgresDriver.ts` | PostgreSQL driver implementation |
| `src/dialects/sqlite/SqliteDriver.ts` | SQLite driver implementation |
| `src/dialects/ReplicationRouter.ts` | Read Replica routing |
| `src/dialects/TransactionSessionManager.ts` | Transaction session management |
| `src/metadata/LayeredMetadataStore.ts` | Core of the layered metadata |
| `src/metadata/MetadataContext.ts` | AsyncLocalStorage-based context |
| `src/integration/nestjs/index.ts` | NestJS module entry point |
| `src/DatabaseClient.ts` | Database connection singleton |

---

## Documentation Principles

- Keep each document as small as it needs to be. Do not produce a large bundle of documents at once.
- Do not make maintainer-only decisions inside a document. Ask first, and write only after you have the answer. In this project, only the maintainer decides:
  - The names and shapes of the public API
  - Changes to existing behavior and the meaning of error codes
  - Release timing and versions
  - Any direction that contradicts an instruction the maintainer gave earlier
- Agents make every other decision themselves and give the reasons. They label it "Agent decision" in the PR body or report.
- Lead with the conclusion. Background and reasoning come after it.
- Structure docs so a reader moves from an index down to the details. In `docs/`, the VitePress sidebar is the index (`docs/.vitepress/config.mts`). Add every new page to the sidebar. Do not pack several topics into one page. The goal is that a reviewer starts at the index and opens only the parts they need.
- `docs/` holds the English docs, and `docs/ko/` holds the Korean version of the same pages. When you change one side, change the other in the same commit.
- Write every document so that a first-time reader can follow it. Explain in plain words first and put the details after. Use an analogy only when it fits naturally. Do not reach for uncommon words or awkward phrasing to make an analogy work.
- Every Korean sentence gets reviewed. The pattern checks in "Proofreading Procedure" below are not enough on their own. Before a commit, a reviewer reads every Korean sentence that the commit changes. The reviewer must not be the one who wrote the sentence. A sentence written by an agent is reviewed by a different agent.

## Korean Writing Rules

These rules apply to the Korean documents in `docs/ko/` and `internal/`. Korean comments in `docs/ko/` code samples also follow "Code Comment Rules". Code, identifiers, commit messages, PRs, `src/` comments, and tests are written in English and follow the project's conventions. Product names keep their original spelling. The landing copy in `docs/ko/index.md` stays in English. Technical terms follow rule 17.

1. One sentence carries one piece of information. When three or more clauses chain together, split the sentence or turn it into a list.
2. Do not put a comma after a connective ending (~고, ~며, ~지만, ~면, ~므로, ~는데, ~어서, ~려면).
3. Do not drop particles or verb endings. Body text ends in complete sentences. Do not end a sentence with a bare string of nouns. Table cells and short list labels are exceptions.
4. Write body text in 합니다체 (formal polite style). Mix in 해요체 only occasionally, for suggestions or light guidance. Do not fill a whole document with 해요체. Never use 반말 (the plain ~한다 style).
5. Use one name for one thing. Do not call the same thing 행, 레코드, and 로우 by turns. Names follow `internal/korean-glossary.md`. Before using a term that is not in the glossary, add it to the glossary.
6. Do not repeat the same content across documents. Write it in one document and link to it from the others. A `docs/ko/` page matching the content of the same page in `docs/` is not repetition.
7. Use bold only to define a term. The lead-in of a list that explains options or items one by one also counts as a definition. Do not use bold for emphasis.
8. Do not insert parentheses in the middle of a sentence. Put supplementary notes such as sources, references, and defaults at the end of the sentence or clause. Parentheses right after a term that give its original word or code name, as in rule 17, are the exception.
9. Do not refer to options by labels like A안 or K1. Give them short names.
10. Use "~할 수 있습니다" only to express possibility. When something is a fact, state it outright.
11. Do not start consecutive sentences with "또한", "따라서", or "즉".
12. Avoid translationese. Replace "~를 통해", "~에 대해", "~에 있어서", "~되어지다", and "~에 의해" with other expressions. Words for actions follow the "동작을 나타내는 말" table in the glossary. Corrected examples are in "Code Comment Rules".
13. Do not translate English docs sentence by sentence. Take only the facts and write them anew in Korean. Rework the paragraph order and sentence boundaries too. Do not carry English adverbs or pronouns over literally either. For example, do not render silently as "조용히" or your as "당신의".
14. Do not write sentences that introduce the document itself. Instead of "이 가이드에서는 ~를 다룹니다" or "~를 아래에 모아 뒀습니다", go straight into the content.
15. Name section headings with the noun forms common in Korean developer docs, such as "타입 변경" and "새 경고와 로그". Descriptive headings ending in "~하는 곳" or "~하는 것" are translationese.
16. Do not use dashes (—, --). Replace them with a colon or a conjunction.
17. Do not force development terms into Korean. For example, do not render source as "원천" or hook as "갈고리". When developers actually use a transliteration, use it. Attach the original word on first use, as in 커밋(commit) and 마이그레이션(migration). When there is no established transliteration, or you are unsure, keep the English as is, like upsert. When a natural Korean word is already in wide use, use that word.

Corrected examples:

| Before | After |
|---|---|
| SQLite는 설정이 간단하지만, 쓰기는 한 번에 하나뿐이고, 스키마 한정이 없으며, 트랜잭션은 차례로 대기합니다. | SQLite는 설정이 간단합니다. 하지만 쓰기는 한 번에 하나만 실행합니다. 스키마 한정 식별자도 지원하지 않습니다. 트랜잭션은 차례로 대기합니다. |
| 풀이 끊긴 연결 폐기 후 다음 쿼리 시 새 연결. | 풀은 끊긴 연결을 버립니다. 그리고 다음 쿼리를 실행할 때 새 연결을 엽니다. |
| 파라미터 바인딩을 통해 SQL 인젝션을 막을 수 있다. | 파라미터 바인딩으로 SQL 인젝션을 막습니다. |

Rules 1 to 3 work together. Keeping particles and endings does not mean writing long sentences. Write several short sentences, and make each one complete.

## Code Comment Rules

These rules cover Korean comments in `docs/ko/` code samples. The goal is that a later reader understands them right away. They cover only the comments; the code stays unchanged.

1. The first line of a comment states the core of the feature briefly. Leave one blank line, then write the details.
2. Write the details one sentence per line. When they run long, split them into paragraphs with blank lines.
3. A comment on a declaration is a multi-line block even when it is a single sentence. This covers functions, classes, entity properties, methods, and exported constants. A `//` comment inside a function body that explains a specific line stays on one line.
4. Where you can, make the detail sentences follow on from each other. Show how sentences relate with "그래서", "반면", "다만", and "그리고". Do not force a connection. The conjunction must match the actual relationship between the two sentences. Do not use "그래서" unless the first sentence is the reason for the second.
5. For words that describe actions, use the Sino-Korean words established in developer docs. The list is the "동작을 나타내는 말" table in the glossary.
6. Do not translate English sentences literally. Do not make code or a file the subject of verbs like "안다" (knows) or "정한다" (decides). Phrases that state the scope something needs, such as "이 인터페이스만 알고 있으면 됩니다", read naturally, so use them.
7. Prefer a precise word over a plain word that can be read two ways. Do not over-paraphrase either.
8. Do not refer back to values mentioned earlier by count, as in "두 값". Repeat their names. When referring to a property, attach its code name, as in 생성 일시(createdAt).
9. Do not translate error messages or log text, because the ORM prints them in English. Only the explanatory sentences follow these rules.
10. A short label such as "이름" or "삭제 일시" is enough for a property, and the label does not need to be a sentence. Add a blank line and full sentences only when behavior or conditions need explaining.

```typescript
@Entity()
export class Post {
  /**
   * 제목
   */
  @Column()
  title!: string;

  /**
   * 삭제 일시
   *
   * 값이 있으면 소프트 삭제된 행으로 보고 find()의 결과에서 제외합니다.
   */
  @DeletedAt()
  deletedAt?: Date | null;
}

/**
 * id에 해당하는 게시글을 삭제합니다.
 *
 * 삭제한 행이 있으면 true를 반환합니다.
 * 반대로 해당하는 행이 존재하지 않았으면 false를 반환합니다.
 */
async function removePost(id: number): Promise<boolean> {
  const result = await em.delete(Post, { id });
  return result.affected > 0;
}
```

Corrected examples:

| Before | After | Why |
|---|---|---|
| EntityManager는 이 계약만 압니다. | EntityManager는 이 인터페이스만 알고 있으면 됩니다. | It asserts that code "knows" something. It is a literal rendering of "knows only". |
| 드라이버 선택은 DatabaseClient가 한곳에서 정합니다. | 어떤 드라이버를 쓸지는 DatabaseClient에서 결정합니다. | It makes the class the subject. "결정합니다" is clearer than "정합니다". |
| find()는 행 배열을 돌려줍니다. | find()는 행 배열을 반환합니다. | "돌려주다" is a literal rendering of "return". |
| 두 시각은 ORM이 채웁니다. | 생성 일시(createdAt)와 수정 일시(updatedAt)는 ORM이 채웁니다. | "두 시각" refers back to earlier values by count. |
| id가 없으면 넣고 있으면 행을 통째로 바꿉니다. | id가 없으면 삽입합니다. 있으면 행을 교체합니다. | It over-paraphrases. "넣고 있으면" can also be read as a progressive. |
| id의 행을 지웁니다. | id에 해당하는 행을 삭제합니다. | Use the established Sino-Korean verb. |
| 드라이버를 바꿔도 아래 동작은 유지해야 합니다. 그래서 EntityManager는 ISqlDriver에만 의존합니다. | EntityManager는 ISqlDriver만 알고 있으면 됩니다. 그래서 드라이버를 바꿀 때는 구현만 교체하면 됩니다. | It joins the sentences with "그래서" although the first sentence is not the reason for the second. |
| 처음 넣은 시각(created_at) | 생성 일시(createdAt) | Use the glossary name and the property's code name. |

## Proofreading Procedure

After finishing a document, count the patterns with the commands below. Run them in bash, because zsh does not split `$f` into separate files.

```bash
f=$(ls docs/ko/*.md internal/korean-glossary.md)   # files to check
grep -noE "[가-힣](하면|므로|하고|지만|으나|는데|이면|려면|어서|아서|하여|해서|며|고)," $f   # comma after a connective ending
grep -no "\*\*" $f                                          # bold
grep -noE "—| -- " $f                                       # dashes
grep -noE "할 수 있|될 수 있|쓸 수 있" $f                    # "can" expressions
grep -noE "(^|\. )(또한|따라서|즉|나아가)[ ,]" $f            # conjunctions at the start of a sentence
grep -noE "[을를] 통해|에 대해|에 있어서|되어지|에 의해" $f   # translationese
grep -noE "조용|당신의|모아 뒀|정리했습니다|이 가이드에서는|이 페이지에서는|돌려줍" $f   # expressions flagged in this project
```

The target is zero commas after connective endings and zero dashes. A `--` inside a code block is a command-line flag, so leave it. Keep bold only for term definitions. Read each remaining hit one by one and keep only the ones that belong.

Do not stop once the counts look right. Reread every corrected sentence from the start. Check that no meaning changed during mechanical edits. When you replaced a word in bulk, check the particle that follows it too. For example, after replacing "로우" with "행", "로우를" must become "행을".

Changing a section heading changes its anchor. Fix the links that point to that anchor as well. Then run `pnpm docs:check` to confirm that no links are broken.

Spell out abbreviations a reader may not know the first time they appear.

## References

- im-not-ai: a tool that catalogs 85 Korean AI writing-style patterns. https://github.com/epoko77-ai/im-not-ai
- KatFishNet: a paper that measures comma, spacing, and part-of-speech distributions in Korean written by LLMs. https://arxiv.org/abs/2503.00032
