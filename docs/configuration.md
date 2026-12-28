# Configuration Guide

This guide walks through every configuration option Stingerloom offers, starting from "just make it work" and building toward production-grade setups. Each section explains **why** the option exists before showing how to use it.

## Basic Connection

Before anything interesting happens, Stingerloom needs to talk to a database. You tell it where the database lives, how to authenticate, and which entities to manage.

### PostgreSQL

```typescript
import { EntityManager } from "@stingerloom/orm";
import { User } from "./user.entity";

const em = new EntityManager();
await em.register({
  type: "postgres",
  host: "localhost",
  port: 5432,
  username: "postgres",
  password: "password",
  database: "mydb",
  entities: [User],
  synchronize: true,
});
```

#### The `schema` option

PostgreSQL adds a level between the database and its tables: a **schema** is a namespace, and every database starts with one called `public`. The `schema` option names the schema this connection works in (default: `"public"`). It controls three things:

- **Name resolution.** Every new pooled connection runs `SET search_path TO "<schema>"` before the pool hands it out, so unqualified table names in generated SQL resolve there. If that statement fails, the pool discards the connection and the operation that asked for it fails with the error.
- **DDL target.** `synchronize` creates and alters tables in that schema and provisions ENUM types there; `migrate:generate` introspects it. The schema itself is created when missing.
- **Multi-tenancy baseline.** The schema-based tenant strategies (`search_path`, `schema_qualified`) switch away from it inside a tenant context and fall back to it outside one -- see [Multi-Tenancy](./multi-tenancy.md).

```typescript
await em.register({
  type: "postgres",
  // ...
  schema: "app",   // tables live in "app", not "public"
});
```

A single entity can live in a schema of its own with `@Entity({ schema })`. That table is then always addressed as `"schema"."table"`, whatever this option or the active tenant says -- which is how a table is kept shared across tenants in a schema-per-tenant setup. See [Shared tables](./multi-tenancy.md#shared-tables-pinning-an-entity-to-a-schema). MySQL and SQLite have no schema level; the option is ignored there.

### MySQL / MariaDB

```typescript
await em.register({
  type: "mysql",        // Use "mariadb" for MariaDB
  host: "localhost",
  port: 3306,
  username: "root",
  password: "password",
  database: "mydb",
  entities: [User],
  synchronize: true,
  charset: "utf8mb4",   // utf8mb4 is required to store 4-byte characters like emojis
});
```

Use `type: "mariadb"` for a MariaDB server. With `type: "mysql"`, the ORM uses MySQL's feature set even when the server is MariaDB: `uuid` columns are created as `CHAR(36)`, and `insertManyAndReturn()` throws `ORM_UNSUPPORTED_DATABASE` because MySQL has no `INSERT ... RETURNING`. When the server's version says MariaDB, the connection logs a warning about this once per server version. The ORM does not switch the type for you: on an existing schema, `synchronize` with `type: "mariadb"` changes `uuid` columns from `CHAR(36)` to MariaDB's `UUID` type with `MODIFY COLUMN`.

#### MySQL 8 logins without TLS

MySQL 8 signs users in with `caching_sha2_password` by default. When the server has not cached the user's credentials, as after a restart, mysql2 sends the password encrypted with the server's RSA public key. mysql2 3.26 and later do not ask the server for that key over a connection without TLS, because a machine on the network path could replace the key and read the password. Such a connection fails with `ORM_CONNECTION_FAILED` and mysql2's message `Server requested authentication using caching_sha2_password, which needs the server's RSA public key`.

Any one of these options makes the login work. They are listed safest first:

```typescript
// 1. Connect over TLS: the password does not need the RSA key.
ssl: true,

// 2. Pin the server's key. MySQL reports it in the
//    Caching_sha2_password_rsa_public_key status variable.
serverPublicKey: fs.readFileSync("/path/to/public_key.pem", "utf8"),

// 3. Let mysql2 fetch the key without TLS. Use it only on a network you
//    trust, such as a local Docker container or a CI service.
allowPublicKeyRetrieval: true,
```

`serverPublicKey` and `allowPublicKeyRetrieval` need mysql2 3.26 or later. Earlier releases request the key even without TLS and do not have these options, so they ignore both and print `Ignoring invalid configuration option`. A replica with a key of its own sets `serverPublicKey` on its node in [`replication`](#read-replica-read-write-splitting).

### SQLite

```typescript
await em.register({
  type: "sqlite",
  host: "",
  port: 0,
  username: "",
  password: "",
  database: "./mydb.sqlite",  // File path
  entities: [User],
  synchronize: true,
});
```

SQLite stores everything in a single file. There is no server to connect to, which is why host/port/username/password are empty. This makes it perfect for testing, prototyping, and embedded applications.

#### Using `node:sqlite`

By default the ORM opens the file with the `better-sqlite3` package. With `sqliteModule: "node:sqlite"` it uses the SQLite built into Node.js instead, so there is no package to install and no native binary to rebuild when Node.js is upgraded.

```typescript
await em.register({
  type: "sqlite",
  database: "./mydb.sqlite",
  sqliteModule: "node:sqlite", // default: "better-sqlite3"
  entities: [User],
  synchronize: true,
});
```

- **Node.js version.** It needs Node.js 22.16 or later on the 22 line, or 24 or later. On a release without the parts the ORM uses (23.x included), `register()` fails with `MISSING_DEPENDENCY`. Node.js 22 prints an `ExperimentalWarning` when the module first loads.
- **Behavior.** SQL, schema sync, transactions and results are the same as with better-sqlite3. A statement waits up to 5 seconds for a lock another connection holds, as with better-sqlite3.
- **Errors.** The driver error carries SQLite's result code name in `code`, such as `SQLITE_CONSTRAINT_UNIQUE`, the same names better-sqlite3 uses. For a unique or foreign key violation it is the `cause` of the ORM's error. `node:sqlite`'s own `errcode` and `errstr` stay on it.

### Option validation

`register()` validates the options before connecting and throws one `INVALID_CONFIG` error that lists every problem at once — naming the connection that failed in multi-connection setups.

- **Required fields.** `type`, `database` and `entities`, plus `host`, `port`, `username` and `password` for MySQL, MariaDB and PostgreSQL.
- **Values.** Every option that is set must hold a value it accepts. An option with a fixed list of values (`synchronize` and its `mode`, `tenantStrategy`, `tenantOnMissingContext`, `publicTenantBehavior`, `tenantColumnType`, `unknownWriteKeys`, `replication.strategy`, `sqliteModule`) rejects anything else and names the closest value, so `tenantStrategy: "tenant-column"` fails with `Did you mean "tenant_column"?` instead of booting with no tenant scoping. Counts such as `pool.max`, `connectionLimit` and `retry.maxAttempts` must be positive integers; durations such as `queryTimeout` and `pool.idleTimeoutMs` must be finite numbers of zero or more, so `NaN` and `"10"` are rejected. `namingStrategy`, each `plugins` entry and `cache.store` must have their interface's methods: `namingStrategy: "snake"` fails here rather than as a `TypeError` while entities are set up.
- **Nested objects.** `pool`, `retry`, `cache`, `logging`, `synchronize` and `replication` reject a key they do not declare and name the closest one: `pool: { maxx: 10 }` fails with `Did you mean 'max'?`. `ssl` is handed to the database driver as is, so it keeps keys the ORM does not list.
- **Unknown top-level keys.** These log a warning with the closest valid key instead of failing: `synchronise` logs `Did you mean 'synchronize'?`. This matters when the options come from a ConfigService and TypeScript cannot catch the typo. It is a warning, not an error, because one config object may also carry fields for another consumer.

---

## synchronize Option

### Why does this exist?

When you add a new `@Column()` to an entity or create a brand new entity class, the database does not magically know about it. Someone or something needs to run `ALTER TABLE` or `CREATE TABLE` statements. The `synchronize` option automates this process during development so you do not have to write DDL by hand every time you change an entity.

### The four modes

| Value | Behavior | When to use |
|-------|----------|-------------|
| `false` | **No sync** (default) -- schema is never modified | Production. You control the schema through migrations. |
| `true` | **Full sync** -- creates tables, and adds, alters and drops columns to match entities | Development only. If you remove a column from an entity, the database column and all its data are dropped. |
| `"safe"` | **Safe sync** -- creates new tables and adds new columns; never alters, drops, or renames | Staging. New things appear, old things are left alone. No data loss. |
| `"dry-run"` | **Dry run** -- logs the DDL that would be executed, without running it | Pre-deployment review. Column changes of existing tables are logged as SQL. A new table is one line without its columns, `Would CREATE TABLE <table>`. Indexes and foreign keys are not logged as SQL either: each table gets one line, `Would register FKs/indexes for <table>`, whether or not there is one to create. |

```typescript
await em.register({
  // ...
  synchronize: "safe",
});
```

### Real-world danger scenarios

**Full sync (`true`) in production -- the nightmare scenario:**
On Monday, your entity has a `nickname` column. On Tuesday, you decide to rename it to `bio`. Full sync sees that `nickname` no longer exists in the entity, so it runs `ALTER TABLE user DROP COLUMN nickname`. All user nicknames are gone. Then it creates `bio` as a new empty column. This is not a rename -- it is a delete and a create.

Full sync does rename a column when it can prove the rename: the entity declares `@Column({ renamedFrom: "nickname" })`, or the two names read as the same column (`nickname` -> `nickName`). Anything less certain is reported and applied as the drop + add above, because renaming on a guess is how a dropped column's rows resurface under a new name. See [Column Rename Detection](./migrations.md#column-rename-detection).

**Safe sync (`"safe"`) -- the safety net:**
Same scenario, but with safe sync. The ORM creates a new `bio` column but leaves `nickname` alone. No data is lost. You can migrate the data manually and drop the old column when you are ready.

Safe mode reports what it declined to do, so an untouched schema never masquerades as a synchronized one:

```
WARN [SchemaRegistrar] [sync] safe mode skipped 2 schema change(s): 1 ALTER COLUMN, 1 DROP COLUMN (user.email, user.nickname). Apply them with synchronize.mode: true or a migration; set synchronize.logDDL: true to log each skipped statement.
```

With `logDDL: true`, each skipped statement is also logged in full:

```
INFO [SchemaRegistrar] [skipped: safe mode] ALTER TABLE `user` MODIFY COLUMN `email` VARCHAR(64) NOT NULL
INFO [SchemaRegistrar] [skipped: safe mode] ALTER TABLE user DROP COLUMN nickname
```

The case worth watching is a widened column: change `varchar(50)` to `varchar(255)` in the entity and safe mode leaves the database at 50, so the mismatch only surfaces later as a truncation error on INSERT. The warning is what tells you to run the migration.

**Dry run (`"dry-run"`) -- the preview:**
Same scenario again. The ORM prints the DDL to your console -- `ALTER TABLE user ADD COLUMN display_name varchar(255)` -- but does not execute it. You review the output, maybe adjust your migration file, and apply it yourself.

> **Warning:** Only use `synchronize: true` in development environments. In production, use [migrations](./migrations.md) instead.

### Options object form

The four bare values above couple three independent concerns: *resilience*, *destructive-change safety*, and *DDL visibility*. Pass an object to control them individually:

```typescript
await em.register({
  // ...
  synchronize: {
    mode: "safe",                  // base mode (true | "safe" | "dry-run")
    continueOnError: false,         // abort registerEntities() on first DDL failure
    failOnDestructiveChange: true,  // throw before DROP COLUMN / RENAME COLUMN / narrowing ALTER
    logDDL: true,                   // log every emitted DDL statement
  },
});
```

| Flag | Default | What it does |
|------|---------|--------------|
| `mode` | required | Base mode — same as the bare-form values. |
| `continueOnError` | `true` | When `false`, the first DDL failure throws `OrmError(SCHEMA_SYNC_FAILED)` instead of degrading to a warning. Use this when you'd rather see boot fail loudly than discover a half-migrated schema in the logs. Whatever its value, boot fails when the existing tables cannot be read to compare them with the entities, and on a column type that is neither built in nor registered with `ColumnTypeRegistry` — those are not failing statements. |
| `failOnDestructiveChange` | `false` | When `true`, DROP COLUMN, narrowing ALTER (e.g. `varchar(255) → int`, `varchar(255) → varchar(64)`, a MySQL `ENUM` that loses a value) and RENAME COLUMN throw `OrmError(SCHEMA_SYNC_DESTRUCTIVE_CHANGE)` before executing — useful as a production tripwire. (Tables are never dropped by synchronize, so there is nothing to guard there.) |
| `logDDL` | `false` | When `true`, every emitted DDL is logged at info level (CREATE TABLE, ALTER, RENAME, DROP, FULLTEXT INDEX, etc.). Under `"safe"` it also logs the statements the mode skipped, prefixed with `[skipped: safe mode]`. |

The bare forms (`true`, `"safe"`, `"dry-run"`, `false`) still work and normalize to the same defaults above — no migration is required.

### PostgreSQL ENUM types

On PostgreSQL an enum column is a reference to a named type, not a value list carried by the column, so a table cannot be created before the type exists. Synchronize provisions those types before it touches any table:

- A type named by an enum column but missing from the database is created (`CREATE TYPE "post_status" AS ENUM (...)`).
- A value the entity declares but the type does not have is appended (`ALTER TYPE ... ADD VALUE`), inserted at its declared position so `ORDER BY` on the column keeps matching the `enumValues` order. It is added to the type the column uses, which keeps its name when the column is renamed. That type has to be in the schema of the connection; to add values to a type in another schema, write a migration by hand.
- A value the database has but the entity no longer declares is **reported, never removed**. PostgreSQL cannot drop an enum value in place -- doing so means recreating the type and every column that uses it, which belongs in a migration you review.

Both operations are additive, so `"safe"` applies them: withholding them would break the CREATE TABLE and ADD COLUMN that safe mode does perform. `"dry-run"` logs the statements instead:

```
INFO [SchemaRegistrar] [dry-run] Would CREATE TYPE post_status_enum AS ENUM ('draft', 'published')
INFO [SchemaRegistrar] [dry-run] Would ALTER TYPE post_status_enum ADD VALUE IF NOT EXISTS 'archived' BEFORE 'published'
```

MySQL and SQLite need none of this -- MySQL carries the values in the column's own `ENUM(...)` type and SQLite stores the column as `TEXT`. On MySQL / MariaDB a changed value list is a change to the column: full sync applies it with `MODIFY COLUMN`, `"safe"` skips it like any other ALTER, and a removed value counts as a narrowing ALTER for `failOnDestructiveChange`. See [ENUM Value Synchronization](./migrations.md#enum-value-synchronization-postgresql).

### Several entities on one table

Several entities may name the same table, each with some of its columns. synchronize and `migrate:generate` treat it as one table. It gets the columns, indexes and foreign keys of all of them, and a column is left over only when none of them declares it.

- When two entities declare the same column differently, the one that comes first in `entities` counts. An `enum` column takes the values of both.
- A column that one of them declares with `@ComputedColumn` is generated, whatever the order.
- The primary key is the one the first entity declares.
- When you insert through several of them, a column that only some declare has to be nullable or have a default.
- List all of them in the `entities` of one connection. Full sync drops the columns of an entity it does not know about.

### What synchronize leaves alone

On a table that already exists, synchronize compares columns and creates the indexes and foreign keys an entity adds. It does not compare column defaults, `onDelete` / `onUpdate`, removed or redefined indexes, or `@ComputedColumn` expressions, so an edit to one of those is not applied. When a relation references another table, the constraint to the old one stays too, and rows have to satisfy both. On SQLite only the old one is there. A constraint whose relation references another column of the same table stays as it was. When a table already existed, each boot logs one line naming the kinds your entities use:

```
INFO [SchemaRegistrar] [sync] synchronize does not apply these to existing tables: changed column defaults, removed or redefined indexes. Write a migration for them (see docs/migrations.md#what-the-schema-diff-does-not-compare).
```

The full table, with what `migrate:generate` does for each kind, is in [What the Schema Diff Does Not Compare](./migrations.md#what-the-schema-diff-does-not-compare).

---

## Connection Pooling

### Why connection pooling matters

Opening a new database connection is expensive. Each connection involves a TCP handshake, authentication, and SSL negotiation. On most systems, this takes 30-80 milliseconds. That may sound small, but consider an API server handling 200 requests per second. If every request opens and closes its own connection, you spend 6-16 seconds per second just on connection overhead. That is physically impossible.

Think of it like a taxi stand at an airport. Instead of calling a new taxi every time a passenger arrives (waiting for it to drive from wherever it was parked), you keep a fleet of taxis waiting at the curb. When a passenger arrives, they grab an available taxi. When they are done, the taxi returns to the stand for the next passenger. That is a connection pool.

### Configuration

```typescript
await em.register({
  type: "postgres",
  // ...
  pool: {
    max: 20,                // Maximum connections in the pool (default: 10)
    min: 5,                 // Minimum idle connections kept warm (default: 0)
    acquireTimeoutMs: 5000, // How long to wait for a free connection (default: 30000ms)
    idleTimeoutMs: 30000,   // How long an idle connection stays alive (default: 10000ms)
  },
});
```

**What each setting means:**

- **`max: 20`** -- At most 20 simultaneous connections. If all 20 are busy and request #21 arrives, it waits in line (up to `acquireTimeoutMs`). Setting this too high wastes database memory; too low causes queuing.
- **`min: 5`** -- Always keep at least 5 connections open, even if nobody is using them. This avoids the cold-start penalty when traffic picks up after a quiet period.
- **`acquireTimeoutMs: 5000`** -- If no connection becomes available within 5 seconds, throw an error. This prevents requests from hanging indefinitely when the pool is saturated.
- **`idleTimeoutMs: 30000`** -- If a connection has been sitting idle for 30 seconds and the pool has more than `min` connections, close it. This frees resources during low traffic.

### Database support

| Option | MySQL | PostgreSQL | SQLite |
|--------|-------|-----------|--------|
| `max` | Yes | Yes | Ignored |
| `min` | -- | Yes | Ignored |
| `acquireTimeoutMs` | -- | Yes | Yes |
| `idleTimeoutMs` | -- | Yes | Ignored |

> **Note:** SQLite is file-based with a single connection, so the pool settings are ignored except `acquireTimeoutMs`: how long a statement or a transaction waits while another transaction holds the connection (see [Transactions on SQLite](./transactions.md#transactions-on-sqlite)). There is no TCP overhead because reads and writes go directly to a file on disk.

---

## Connection Retry

### Why connection retry matters

In modern deployments, your application and database often start simultaneously. In Docker Compose, Kubernetes, or any container orchestration system, there is no guarantee that the database will be accepting connections by the time your application tries to connect. Without retry logic, your application crashes on startup with "ECONNREFUSED" and you have to restart it manually.

Connection retry solves this by trying again, waiting a little longer each time.

### Configuration

```typescript
await em.register({
  type: "mysql",
  // ...
  retry: {
    maxAttempts: 5,   // Try up to 5 times (default: 3)
    backoffMs: 500,   // Start waiting at 500ms (default: 1000ms)
  },
});
```

Both fields are optional: a field left out takes its default, so `retry: {}` makes three attempts starting at 1000ms.

### What counts as a failed attempt

Each attempt opens one connection to the server. A server that is down, a login it refuses and a database that does not exist all fail the attempt. Once the last attempt has failed, `register()` throws an `OrmError` with code `ORM_CONNECTION_FAILED` whose `cause` is the driver's own error, so you can tell the failures apart:

```typescript
try {
  await em.register(options);
} catch (e) {
  if (e instanceof OrmError && e.code === OrmErrorCode.CONNECTION_FAILED) {
    const driverCode = (e.cause as { code?: string } | undefined)?.code;
    // "ECONNREFUSED"   server not accepting connections (any database)
    // "28P01"          wrong password (PostgreSQL), "ER_ACCESS_DENIED_ERROR" (MySQL)
    // "3D000"          unknown database (PostgreSQL), "ER_BAD_DB_ERROR" (MySQL)
  }
}
```

Without `retry`, the first failure throws the same way. Earlier versions opened no connection of their own in `register()`, so it succeeded against a server that was down, `retry` never retried, and the failure came back from the first query instead.

`register()` can also fail after it has connected, for example when a relation is invalid or `continueOnError: false` stops the schema synchronization. These failures are not retried. `register()` closes the connection it opened and throws the error, and you can call it again on the same EntityManager. Plugins that were already installed stay, so call `propagateShutdown()` if you do not register again.

### The exponential backoff formula

The wait time between retries is not constant. It doubles each time:

```
delay = backoffMs * 2^(attempt - 1)
```

With `backoffMs: 500`, the actual timeline looks like this:

| Attempt | Formula | Wait before next attempt |
|---------|---------|--------------------------|
| 1st | 500 * 2^0 | 500ms |
| 2nd | 500 * 2^1 | 1,000ms |
| 3rd | 500 * 2^2 | 2,000ms |
| 4th | 500 * 2^3 | 4,000ms |
| 5th | (final attempt) | -- |

The total maximum wait time before giving up is 500 + 1000 + 2000 + 4000 = **7.5 seconds**. This is usually enough for a database container to finish initialization.

Why exponential backoff instead of a fixed delay? If the database is down for a brief network hiccup, the first retry (500ms) catches it quickly. If it is a slower startup (like PostgreSQL recovering from a crash), later attempts give it enough breathing room without hammering the server with connection requests.

### Reporting each retry

Each failed attempt that another attempt follows is logged as a warning. To count them or send them to your own logger instead, pass `onRetry`:

```typescript
await em.register({
  type: "postgres",
  // ...
  retry: {
    maxAttempts: 5,
    backoffMs: 500,
    onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
      metrics.increment("db.connect_retry");
      logger.warn(`Attempt ${attempt}/${maxAttempts} failed, retrying in ${delayMs}ms`, { cause: error.cause });
    },
  },
});
```

`error` is the attempt's `OrmError` with code `ORM_CONNECTION_FAILED`, and its `cause` is the driver error, as in [What counts as a failed attempt](#what-counts-as-a-failed-attempt). The callback runs before the wait, and the ORM does not log its own warning for that attempt. The last attempt does not come here: `register()` throws its error. An error the callback throws is logged, and the retries go on.

---

## Connections Lost After Startup

`retry` covers `register()`. A connection can also fail later, while nothing is running on it: the database restarts, a failover moves the primary, an administrator terminates the session, or a firewall drops an idle connection. No call is waiting on that connection, so the error cannot be thrown to one. `onConnectionError` receives it:

```typescript
await em.register({
  type: "postgres",
  // ...
  onConnectionError: (error) => {
    metrics.increment("db.connection_lost");
    logger.warn(error.message, { cause: error.cause });
  },
});
```

The error is an `OrmError` with code `ORM_CONNECTION_LOST`; `cause` is the driver error. Each lost connection is reported once. Without the option, the ORM logs the error as a warning.

There is nothing to repair in the callback. The pool has already discarded the connection and opens a new one for the next query. A transaction that was using the connection fails with `ORM_CONNECTION_LOST`, thrown to its caller. Nothing it wrote was committed, so it can run again. A transaction whose connection is lost while its COMMIT runs fails with `ORM_TRANSACTION_OUTCOME_UNKNOWN` instead, because it may have committed ([Errors](./api-reference.md#errors)). The replica pools of the connection report to the same callback. Every other connection, a named one or a per-tenant database, takes the option in its own options.

What does not come here: an error of a statement is thrown to the caller of that statement, and a connection that `register()` or a query cannot open is thrown as `ORM_CONNECTION_FAILED`.

PostgreSQL, MySQL and MariaDB. SQLite has no network connection to lose.

## Query Logging

### Why query logging matters

An ORM generates SQL for you, which is the whole point. But when something goes wrong -- a query returns unexpected results, a page loads slowly -- you need to see the actual SQL being sent to the database. Query logging makes the invisible visible.

### Basic logging

```typescript
await em.register({
  // ...
  logging: true,
});
```

### What the output looks like

When `logging: true` is enabled, every SQL statement appears in your console with its parameters:

```
[Query] SELECT "id", "name", "email", "age" FROM "user" WHERE "is_active" = $1 [true]  (12ms)
[Query] INSERT INTO "user" ("name", "email", "age") VALUES ($1, $2, $3) RETURNING "id" ["Alice", "alice@example.com", 28]  (8ms)
[Query] UPDATE "user" SET "name" = $1 WHERE "id" = $2 ["Bob", 42]  (5ms)
```

Each line shows: the SQL statement, the bound parameter values in brackets, and the execution time in milliseconds. The parameters are shown separately from the SQL (using `$1`, `$2` placeholders) because that is how they are actually sent to the database -- as parameterized queries, safe from SQL injection.

### Detailed logging

For finer control, pass an object:

```typescript
await em.register({
  // ...
  logging: {
    queries: true,       // Print every SQL statement (same as logging: true)
    slowQueryMs: 500,    // Warn on queries exceeding 500ms
    nPlusOne: true,      // Enable N+1 query pattern detection
  },
});
```

See the [Logging & Diagnostics](./logging.md) guide for full details on N+1 detection and slow query warnings.

### Programmatic access

You can also retrieve the query log as data, not just console output:

```typescript
const log = em.getQueryLog();
// [
//   { entityName: "User", sql: "SELECT ...", durationMs: 12, timestamp: 1711234567890 },
//   { entityName: "Cat",  sql: "SELECT ...", durationMs: 8,  timestamp: 1711234567920 },
// ]
```

This is useful for building custom dashboards, writing performance tests, or asserting in your test suite that a particular operation uses a specific number of queries.

---

## Query Timeout

### Why query timeout matters

Imagine a query that accidentally scans an entire table of 50 million rows because someone forgot a WHERE clause. Without a timeout, that query runs for minutes, holding a connection from the pool the entire time. Other requests queue up waiting for a connection. Your API becomes unresponsive. One bad query just took down your entire application.

A query timeout is a circuit breaker. If a query does not finish within the specified time, the database kills it and Stingerloom throws a `QueryTimeoutError`. The connection is freed and your application stays healthy.

### Global setting

```typescript
await em.register({
  // ...
  queryTimeout: 5000, // 5-second timeout for every read query
});
```

The timeout applies to the **read path** — `find()` and its variants, pagination, aggregates, and `stream()`. Writes (`save`, `updateMany`, `delete`, raw queries) are not bounded by it.

### Per-query override

Sometimes a specific query legitimately takes longer (e.g., a batch import or a complex report). You can override the global timeout for individual queries:

```typescript
const users = await em.find(User, {
  where: { isActive: true },
  timeout: 2000, // 2-second timeout for this specific query
});
```

### What happens at the database level

Stingerloom does not use JavaScript `setTimeout` to kill queries -- that would only cancel the wait on the client side while the query keeps running on the server, wasting database resources. Instead, it uses the database's own timeout mechanism:

| Database | SQL sent before the query |
|----------|--------------------------|
| MySQL | `SET SESSION max_execution_time = 5000` |
| MariaDB | `SET SESSION max_statement_time = 5` |
| PostgreSQL | `SET LOCAL statement_timeout = '5000ms'` |
| SQLite | `PRAGMA busy_timeout` (bounds lock waits, not statement runtime) |

MySQL's `max_execution_time` is milliseconds and applies to SELECT statements; MariaDB never implemented it — its equivalent is `max_statement_time` in seconds, and Stingerloom picks the right one from the server's version string, so `type: "mysql"` pointed at a MariaDB server works. Since `SET SESSION` outlives the query on a pooled connection, a per-query override is undone afterwards: back to `queryTimeout` when one is set, otherwise to the server's own value (`SET SESSION … = DEFAULT`), so a timeout the server sets for every connection stays in force.

For PostgreSQL, `SET LOCAL` lasts until the transaction the read runs in ends. A read in a transaction of its own needs no restore; one inside a transaction you opened is undone the same way (`SET LOCAL statement_timeout TO DEFAULT`), so a `statement_timeout` set on the role or the database applies to the statements after it.

When the timeout fires, the database aborts the query and Stingerloom throws a `QueryTimeoutError` carrying the timeout value, with the driver's original error as `cause`.

---

## Read Replica (Read/Write Splitting)

### Why read replicas matter

In most applications, reads vastly outnumber writes. A typical web app sends 80-90% SELECT queries and only 10-20% INSERT/UPDATE/DELETE. A single database server handling all of this becomes a bottleneck as traffic grows.

The solution is to create copies of your database (called replicas or slaves) that stay in sync with the primary (master) server. Your application sends all writes to the master and distributes reads across the replicas. Since you can add more replicas without changing your code, this lets you scale read capacity horizontally.

Think of it like a library. There is one original manuscript (the master) that authors can edit. But for readers, you create photocopies (replicas) and put them in reading rooms around the building. More readers? Open more reading rooms. The original manuscript is only accessed for writing.

### Configuration

```typescript
await em.register({
  type: "mysql",
  host: "master.example.com",
  port: 3306,
  username: "root",
  password: "password",
  database: "mydb",
  entities: [User, Post],
  synchronize: true,
  replication: {
    master: {
      host: "master.example.com",
      port: 3306,
      username: "root",
      password: "password",
      database: "mydb",
    },
    slaves: [
      {
        host: "replica1.example.com",
        port: 3306,
        username: "readonly",
        password: "password",
        database: "mydb",
      },
      {
        host: "replica2.example.com",
        port: 3306,
        username: "readonly",
        password: "password",
        database: "mydb",
      },
    ],
  },
});
```

Read replicas work with PostgreSQL, MySQL and MariaDB. `register()` rejects `replication` on SQLite.

### How routing works

Stingerloom automatically decides which server to use:

- **Writes** (`save`, `delete`, `update`, `insertMany`, `deleteMany`, `upsert`) always go to the master.
- **Reads** (`find`, `findOne`, `findWithCursor`, `count`, `explain`) are distributed across slaves using round-robin (replica1, then replica2, then replica1, and so on).
- **Connections:** Each node gets one connection pool, sized by the same `pool` options as the main pool. The first read routed to a node opens its pool, later reads share it, and `propagateShutdown()` closes it. A node takes the connection's options with its own host, port, credentials and database, and its own `ssl` and `serverPublicKey` when it sets them.
- **Failover:** A slave leaves the rotation only when it fails its [health checks](#replica-health-checks), so turn them on in production. When no healthy slave is left, reads go to the master: your application keeps working, just without the read scaling benefit. Without health checks, a read routed to a slave that is down fails.

### Understanding replication lag

There is a catch. When you write data to the master, it takes a small amount of time (typically 10-100 milliseconds, sometimes more under heavy load) for that change to propagate to the replicas. This delay is called **replication lag**.

Consider this sequence:

```typescript
// Step 1: Write to master
await em.save(User, { id: 1, name: "Updated Name" });

// Step 2: Read from replica (10ms later)
const user = await em.findOne(User, { where: { id: 1 } });
// user.name might still be "Old Name" because the replica has not caught up yet!
```

When you need to read the most recent data immediately after a write, use the `useMaster` option to force the read to go to the master:

```typescript
await em.save(User, { id: 1, name: "Updated Name" });

const user = await em.findOne(User, {
  where: { id: 1 },
  useMaster: true, // Bypass replicas, read directly from master
});
// user.name is guaranteed to be "Updated Name"
```

Use `useMaster` sparingly. If every read uses `useMaster`, you have eliminated the benefit of having replicas.

### Replica health checks

In production, replicas can go down or fall behind. Stingerloom's `ReplicationRouter` supports automatic health monitoring that removes unhealthy replicas from the rotation and re-adds them when they recover.

```typescript
await em.register({
  type: "postgres",
  // ...
  replication: {
    master: { /* ... */ },
    slaves: [ /* ... */ ],
    healthCheck: {
      enabled: true,
      intervalMs: 5000,          // Check every 5 seconds (default)
      query: "SELECT 1",         // Health check SQL (default)
      failureThreshold: 3,       // Remove after 3 consecutive failures (default)
      recoveryThreshold: 2,      // Re-add after 2 consecutive successes (default)
    },
  },
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | `boolean` | `false` | Enable automatic health checks |
| `intervalMs` | `number` | `5000` | Milliseconds between checks |
| `query` | `string` | `"SELECT 1"` | SQL query used to verify the replica is alive |
| `failureThreshold` | `number` | `3` | Consecutive failures before marking a replica as down |
| `recoveryThreshold` | `number` | `2` | Consecutive successes before marking a recovered replica as available |

When a replica fails the health check `failureThreshold` times in a row, it is removed from the round-robin rotation. Reads automatically fall back to remaining healthy replicas or the master. When the failed replica passes `recoveryThreshold` consecutive checks, it is added back.

Each check runs `query` on a connection from the node's pool. A check still waiting on a slow node is not overlapped by the next one, so the thresholds count consecutive checks. `propagateShutdown()` stops the checks.

---

## Multi-DB Connections

Sometimes your application talks to more than one database. For example, your main MySQL database stores users and posts, while a separate PostgreSQL database stores analytics events. Stingerloom supports this with named connections.

```typescript
// Primary DB (MySQL)
const primaryEm = new EntityManager();
await primaryEm.register({
  type: "mysql",
  // ...
  entities: [User],
  synchronize: true,
}, "primary");

// Analytics DB (PostgreSQL)
const analyticsEm = new EntityManager();
await analyticsEm.register({
  type: "postgres",
  // ...
  entities: [Log],
  synchronize: true,
}, "analytics");

// Use each independently
const users = await primaryEm.find(User);
const logs = await analyticsEm.find(Log);

console.log(primaryEm.getConnectionName());   // "primary"
console.log(analyticsEm.getConnectionName()); // "analytics"
```

Each connection serves only the entities listed in its own `entities` array. Using an entity on the wrong connection — say `primaryEm.find(Log)` — throws `EntityMetadataNotFoundError` naming the connection and the fix, instead of reaching the database and dying later with a raw `no such table` error (the schema sync correctly skips out-of-scope entities, so that table never existed on this connection). An empty `entities` array keeps the legacy unscoped behavior where the connection serves every known entity. Two things stay allowed on a scoped connection: inheritance relatives of a registered class (querying an STI/TPT child of a registered parent — or the parent of registered children — is a polymorphic query against tables the connection owns), and cascade traversal, which may legitimately reach a relation target outside an `attach()`ed subset scope.

### Multi-DB in NestJS

The NestJS integration module supports named connections natively. Pass a connection name as the second argument to `forRoot()` and `forFeature()`:

```typescript
// app.module.ts
@Module({
  imports: [
    StingerloomOrmModule.forRoot(mysqlOptions),                  // "default"
    StingerloomOrmModule.forRoot(postgresOptions, "analytics"),  // named
    UsersModule,
    AnalyticsModule,
  ],
})
export class AppModule {}

// analytics.module.ts
@Module({
  imports: [StingerloomOrmModule.forFeature([Event], "analytics")],
})
export class AnalyticsModule {}

// analytics.service.ts
@Injectable()
export class AnalyticsService {
  constructor(
    @InjectRepository(Event, "analytics")
    private readonly eventRepo: BaseRepository<Event>,
    @InjectEntityManager("analytics")
    private readonly em: EntityManager,
  ) {}
}
```

When the connection name is omitted, `"default"` is used. This maintains full backward compatibility -- existing code that does not use multi-DB continues to work without changes.

Token helper functions are also available for advanced DI scenarios:

- `getEntityManagerToken(connectionName?)` -- Returns the EntityManager DI token
- `getOrmServiceToken(connectionName?)` -- Returns the OrmService DI token
- `makeInjectRepositoryToken(entity, connectionName?)` -- Returns the Repository DI token

---

## Naming Strategy

The `namingStrategy` option controls how the ORM derives database identifiers (table names, column names, FK/index names) from your TypeScript class and property names. Without a strategy, the ORM uses `DefaultNamingStrategy`, which preserves column names verbatim and derives FK names via SHA1 hashing.

### Built-in: `SnakeNamingStrategy`

Converts `camelCase` property names into `snake_case` database columns — the convention in most PostgreSQL/MySQL codebases.

```typescript
import { SnakeNamingStrategy } from "@stingerloom/orm";

await em.register({
  type: "postgres",
  // ...
  namingStrategy: new SnakeNamingStrategy(),
});
```

With this strategy:

| TypeScript | Database |
|---|---|
| `class UserProfile` | `user_profile` |
| `firstName: string` | `first_name` |
| `@ManyToOne(() => Author) author!: Author` | FK column `author_id` |

The transformation is applied during entity registration **and** during result deserialization (DB column → entity property), so your code never touches `snake_case`.

### Implementing a Custom Strategy

Implement the `NamingStrategy` interface when you have a pre-existing schema that does not match either convention, or when you need organization-specific FK/index prefixes. The interface covers every identifier the ORM generates:

```typescript
import { NamingStrategy } from "@stingerloom/orm";

class UppercaseNamingStrategy implements NamingStrategy {
  tableName(className: string): string {
    // Users → USERS
    return className.toUpperCase() + "S";
  }

  columnName(propertyName: string): string {
    // firstName → FIRST_NAME
    return propertyName.replace(/([A-Z])/g, "_$1").toUpperCase();
  }

  joinColumnName(propertyName: string, referencedColumnName: string): string {
    // author + id → AUTHOR_ID
    return `${propertyName.toUpperCase()}_${referencedColumnName.toUpperCase()}`;
  }

  foreignKeyName(table: string, column: string, referencedTable: string): string {
    return `FK_${table}_${column}_${referencedTable}`.slice(0, 63);
  }

  uniqueIndexName(table: string, columns: string[]): string {
    return `UQ_${table}_${columns.join("_")}`;
  }

  indexName(table: string, column: string): string {
    return `IX_${table}_${column}`;
  }

  compositeIndexName(table: string, columns: string[]): string {
    return `IX_${table}_${columns.join("_")}`;
  }

  jsonIndexName(
    table: string,
    column: string,
    pathSegments: ReadonlyArray<string | number>,
    using: "gin" | "btree",
  ): string {
    const path = pathSegments.length ? `_${pathSegments.join("_")}` : "";
    return `IX_JSON_${table}_${column}${path}_${using}`;
  }
}

await em.register({
  // ...
  namingStrategy: new UppercaseNamingStrategy(),
});
```

### Method Reference

| Method | Called from | Purpose |
|---|---|---|
| `tableName(className)` | Entity registration | Default table name for `@Entity()` without an explicit `name`. |
| `columnName(propertyName)` | Column registration | Default DB column name for `@Column()` without an explicit `name`. |
| `joinColumnName(propertyName, refPk)` | `@ManyToOne`/`@OneToOne` | FK column name when none is declared explicitly (no `@RelationColumn` name and no legacy `joinColumn` option). |
| `foreignKeyName(table, column, refTable)` | DDL generation | Name for the `CONSTRAINT ... FOREIGN KEY` clause. Keep ≤ 63 chars for PostgreSQL. |
| `uniqueIndexName(table, columns)` | `@UniqueIndex` | Name for unique composite indexes. |
| `indexName(table, column)` | `@Index` on property | Name for a single-column index. |
| `compositeIndexName(table, columns)` | `@Index` on class | Name for a multi-column index. |
| `jsonIndexName(table, column, path, using)` | `@JsonIndex` | Name for a JSON path expression index (PostgreSQL). |

MySQL / MariaDB reject an identifier longer than 64 characters. When an index name the strategy returns is longer than that, the ORM cuts it to 55 characters and ends it with `_` and 8 hex characters of the full name's SHA-1, for example `INDEX_customer_subscription_billing_events_externalPaym_07717b0e`. `synchronize` and `migrate:generate` both use the shortened name. PostgreSQL stores a name longer than 63 bytes cut to 63 by itself, and SQLite has no limit, so names stay as returned there. A name you give an index yourself, with `@UniqueIndex(columns, name)` or `@Index(columns, { name })`, is used as written on every database.

### Subclassing `DefaultNamingStrategy`

Extend the built-in strategy when you only need to override one or two methods:

```typescript
import { DefaultNamingStrategy } from "@stingerloom/orm";

class PrefixedFKStrategy extends DefaultNamingStrategy {
  foreignKeyName(table: string, column: string, refTable: string): string {
    return `fk_${table}__${refTable}__${column}`.slice(0, 63);
  }
}
```

Only the overridden method changes; all other identifiers continue to use the default convention.

### Gotchas

- **Naming strategy is applied at registration time.** Changing the strategy on an already-live table requires a migration, not a code change.
- **Identifier length matters.** PostgreSQL truncates identifiers at 63 bytes. `DefaultNamingStrategy` has a hash-fallback path to stay within that limit — replicate it in your custom strategy or your migration will silently rename constraints.
- **The strategy does not control constraint-drop SQL.** It only produces names; if you change strategies after tables exist, old constraints keep their original names until you migrate them.
- **Connections that share an entity class must agree on its names.** Table and column names are written onto the entity class, and every `EntityManager` reads them from there. If a second connection registers the same class with a strategy that resolves different names while the first `EntityManager` is still open, `register()` and `attach()` throw `ORM_INVALID_CONFIG`. Give both connections the same strategy, or call `propagateShutdown()` on the first `EntityManager` before you switch.

---

## Full Options Reference

```typescript
interface DatabaseClientOptions {
  type: "mysql" | "mariadb" | "postgres" | "sqlite";
  host: string;                  // SQLite needs only type, database and entities
  port: number;
  username: string;
  password: string;
  database: string;
  ssl?: boolean | SslOptions;    // TLS (default: none)
  serverPublicKey?: string | Buffer;   // MySQL 8 login without TLS: the server's RSA key (PEM)
  allowPublicKeyRetrieval?: boolean;   // MySQL 8 login without TLS: lets mysql2 ask the server for that key
  sqliteModule?: "better-sqlite3" | "node:sqlite"; // SQLite: the module that opens the file (default: "better-sqlite3")
  entities: (AnyEntity | string)[];    // classes, or glob patterns (needs fast-glob)
  synchronize?: boolean | "safe" | "dry-run" | SynchronizeOptions;  // mode, or object { mode, continueOnError, failOnDestructiveChange, logDDL } (default: false)
  schema?: string;               // PostgreSQL schema (default: "public")
  charset?: string;              // MySQL charset
  datesStrings?: boolean;        // MySQL: raw query results return dates as strings
  timezone?: string;             // Session time zone: "Z", "+09:00", or an IANA name on PostgreSQL (see Dates and Timezones)
  queryTimeout?: number;         // Global query timeout (ms)
  unknownWriteKeys?: "warn" | "throw" | "ignore"; // unknown keys, and related rows no write persists, in save/insert/upsert payloads: log once, reject, or drop silently (default: "warn")
  cache?: boolean | QueryCacheOptions; // query result cache defaults { ttl, maxEntries, store }; false turns it off
  pool?: PoolOptions;            // Connection pool settings
  retry?: RetryOptions;          // Connection retry settings
  onConnectionError?: (error: OrmError) => void; // a pooled connection lost outside a statement (default: a logged warning)
  logging?: boolean | LoggingOptions;  // Query logging
  replication?: ReplicationConfig;     // Read Replica settings
  namingStrategy?: NamingStrategy;     // Custom FK/index naming strategy
  tenantStrategy?: "search_path" | "schema_qualified" | "tenant_column" | "database"; // tenant isolation strategy (default: "search_path")
  tenantColumnName?: string;           // tenant_column strategy: discriminator column name (default: "tenant_id")
  tenantColumnType?: "varchar" | "uuid" | "int" | "bigint"; // tenant_column strategy: column type (default: "varchar")
  tenantColumnLength?: number;         // tenant_column strategy: varchar length (default: 64)
  tenantOnMissingContext?: "throw" | "warn" | "allow"; // tenant_column strategy: read/update/delete policy when no tenant context is active (default: "warn")
  tenantDatabaseResolver?: (tenantId: string) =>  // database strategy: connection name or options of a tenant
    string | DatabaseClientOptions | Promise<string | DatabaseClientOptions>;
  tenantDatabaseMap?: Record<string, string>;     // database strategy: tenant id to connection name, checked first
  eagerProvisionTenants?: string[];    // database strategy: tenants to connect during register()
  publicTenantBehavior?: "default" | "throw"; // database strategy: a query outside a tenant context (default: "default")
  tenantConnectionTtlMs?: number;      // database strategy: close a pool idle for this long (default: 0, never)
  versionOverride?: string;            // use this server version instead of detecting it
  plugins?: StingerloomPlugin[];       // Auto-install plugins on register()
}
```

## CJS/ESM Dual Build

Stingerloom is published as a dual CJS/ESM package. Both module systems work automatically without extra configuration:

```typescript
// ESM (modern, recommended)
import { EntityManager } from "@stingerloom/orm";

// CommonJS (legacy)
const { EntityManager } = require("@stingerloom/orm");
```

Subpath exports are also dual:

| Subpath | Description |
|---------|-------------|
| `@stingerloom/orm` | Full ORM (EntityManager, decorators, dialects, etc.) |
| `@stingerloom/orm/core` | Core only (EntityManager, repositories, query builders) |
| `@stingerloom/orm/decorators` | Decorators only (@Entity, @Column, etc.) |
| `@stingerloom/orm/mysql` | MySQL dialect |
| `@stingerloom/orm/postgres` | PostgreSQL dialect |
| `@stingerloom/orm/sqlite` | SQLite dialect |
| `@stingerloom/orm/metadata` | Layered metadata (multi-tenancy) |
| `@stingerloom/orm/migration` | Migration system |
| `@stingerloom/orm/seeding` | Seeders and `SeederRunner` |
| `@stingerloom/orm/introspection` | Entity generation from an existing database |
| `@stingerloom/orm/schema` | Decorator-free entity definitions |
| `@stingerloom/orm/errors` | Error classes |
| `@stingerloom/orm/plugin` | Plugin system |
| `@stingerloom/orm/nestjs` | NestJS integration module |
| `@stingerloom/orm/testing` | Test helpers |

The `exports` field in `package.json` maps each subpath to the appropriate `import` (ESM) or `require` (CJS) entry point. No configuration needed on your side. Granular subpath imports reduce bundle size when used with tree-shaking bundlers.

## Next Steps

- [Advanced Features](./advanced.md) -- Streaming, event system, query builder, N+1 detection
- [Multi-Tenancy](./multi-tenancy.md) -- Per-tenant data isolation
- [API Reference](./api-reference.md) -- Full method signatures
