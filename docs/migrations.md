# Migrations

## Why Migrations Exist

During development, you might use `synchronize: true` to let the ORM automatically create and alter tables based on your entity definitions. This is convenient. It is also dangerous.

Here is why. Imagine you have a `users` table with 50,000 rows. You rename a column from `phone` to `mobile` in your entity class. With `synchronize: true`, the ORM sees that `phone` no longer exists and `mobile` is new. It does the simplest thing: DROP the `phone` column and ADD a `mobile` column. Every phone number in your database is gone.

**Migrations** solve this problem by letting you write schema changes as explicit, versioned code. Instead of the ORM guessing what changed, you tell it exactly what to do:

```sql
-- What synchronize: true would do (DANGEROUS):
ALTER TABLE "users" DROP COLUMN "phone";
ALTER TABLE "users" ADD COLUMN "mobile" VARCHAR(20);
-- All phone data is lost!

-- What a migration does (SAFE):
ALTER TABLE "users" RENAME COLUMN "phone" TO "mobile";
-- Data preserved. Column renamed.
```

Migrations give you three things that `synchronize: true` cannot:

1. **Safety** -- You control exactly what SQL runs against your database
2. **History** -- Every schema change is version-controlled, just like your code
3. **Rollback** -- If something goes wrong, you can undo the change

---

## Creating a Migration File

A migration is a class with two methods:

- **`up()`** -- Apply the change (move forward)
- **`down()`** -- Undo the change (move backward)

Think of it like an elevator: `up()` takes you to the next floor, `down()` brings you back.

```typescript
// migrations/001_CreateUsersTable.ts
import { Migration, MigrationContext } from "@stingerloom/orm";

export class CreateUsersTable extends Migration {
  async up(context: MigrationContext) {
    await context.query(`
      CREATE TABLE IF NOT EXISTS "users" (
        "id" SERIAL PRIMARY KEY,
        "name" VARCHAR(100) NOT NULL,
        "email" VARCHAR(255) NOT NULL UNIQUE,
        "created_at" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  async down(context: MigrationContext) {
    await context.query(`DROP TABLE IF EXISTS "users"`);
  }
}
```

The `MigrationContext` object gives you two things:

| Property | Description |
|----------|-------------|
| `context.query(sql)` | Execute any SQL statement |
| `context.driver` | Access to the database driver (for DDL helpers, identifier escaping, etc.) |

On PostgreSQL and SQLite both run in the migration's transaction (see [Migrations Run in a Transaction](#migrations-run-in-a-transaction)).

---

## More Migration Examples

### Adding a Column

You shipped the users table last week. Now the product team wants a phone number field. You do not modify the original migration -- you create a new one.

```typescript
// migrations/002_AddPhoneToUsers.ts
export class AddPhoneToUsers extends Migration {
  async up(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" ADD COLUMN "phone" VARCHAR(20) NULL`
    );
  }

  async down(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" DROP COLUMN "phone"`
    );
  }
}
```

The generated SQL on `up()`:

```sql
ALTER TABLE "users" ADD COLUMN "phone" VARCHAR(20) NULL;
```

The generated SQL on `down()` (rollback):

```sql
ALTER TABLE "users" DROP COLUMN "phone";
```

### Adding an Index

Queries filtering by email are slow. You add an index:

```typescript
// migrations/003_AddEmailIndex.ts
export class AddEmailIndex extends Migration {
  async up(context: MigrationContext) {
    await context.query(
      `CREATE INDEX "idx_users_email" ON "users" ("email")`
    );
  }

  async down(context: MigrationContext) {
    await context.query(
      `DROP INDEX "idx_users_email"`
    );
  }
}
```

The `up()` SQL:

```sql
CREATE INDEX "idx_users_email" ON "users" ("email");
```

### Seeding Initial Data

Migrations are not limited to schema changes. You can also insert seed data:

```typescript
// migrations/004_SeedRoles.ts
export class SeedRoles extends Migration {
  async up(context: MigrationContext) {
    await context.query(`
      INSERT INTO "roles" ("name", "description") VALUES
      ('admin', 'Administrator'),
      ('user', 'Regular user'),
      ('guest', 'Guest')
    `);
  }

  async down(context: MigrationContext) {
    await context.query(
      `DELETE FROM "roles" WHERE "name" IN ('admin', 'user', 'guest')`
    );
  }
}
```

---

## How Migration Tracking Works

When you run migrations for the first time, Stingerloom automatically creates a special table called `__migrations`. This table is the ORM's memory -- it records which migrations have already been applied.

For PostgreSQL / SQLite, the table looks like this:

```sql
CREATE TABLE IF NOT EXISTS "__migrations" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL UNIQUE,
  "executed_at" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "checksum" VARCHAR(64)
);
```

For MySQL:

```sql
CREATE TABLE IF NOT EXISTS `__migrations` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(255) NOT NULL UNIQUE,
  `executed_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `checksum` VARCHAR(64)
);
```

Every time a migration runs successfully, a row is inserted with a [checksum](#changed-migrations) of the migration:

```sql
INSERT INTO "__migrations" ("name", "checksum") VALUES ('CreateUsersTable', '9f2c...');
```

When you run migrations again, the runner queries this table first:

```sql
SELECT "name" FROM "__migrations" ORDER BY "id" ASC;
-- Returns: ['CreateUsersTable', 'AddPhoneToUsers']
```

It then compares this list against your registered migrations and only runs the ones that are not in the table yet. This is how migrations are **idempotent** -- running `migrate:run` twice does not apply the same migration twice.

When you rollback, the corresponding row is deleted:

```sql
DELETE FROM "__migrations" WHERE "name" = 'AddPhoneToUsers';
```

### Changed Migrations

A migration that already ran is not run again, so editing it later changes nothing in the database. To catch that, the runner records a checksum with each migration: a SHA-256 of the source of its `up()` and `down()`. When `migrate:run`, `migrate:status` or a rollback finds an applied migration whose checksum differs from the recorded one, it logs a warning:

```
WARN [MigrationRunner] Migration "AddPhoneToUsers" changed after it was applied: ...
```

The warning does not stop the run. Put the change in a new migration instead of editing the applied one.

The checksum covers the compiled code of `up()` and `down()`, not the file. So a different TypeScript version or compile target can change it without any edit, and a helper method they call is not covered. To accept the current version of a migration, set its checksum to NULL. The next `migrate:run` records the current one:

```sql
UPDATE "__migrations" SET "checksum" = NULL WHERE "name" = 'AddPhoneToUsers';
```

A `__migrations` table created before checksums were recorded gets the column on the next run or status check. Its rows have no checksum until the next `migrate:run` fills them in from the migrations as they are then.

---

## Migrations Run in a Transaction

On PostgreSQL and SQLite, the runner applies each migration in a transaction, together with its row in `__migrations`:

```sql
BEGIN;
-- every statement up() runs
INSERT INTO "__migrations" ("name", "checksum") VALUES ('AddPhoneToUsers', '3b7e...');
COMMIT;
```

When any statement fails, the whole migration rolls back. None of its changes are kept, no row is written, and `migrate:status` still lists it as pending, so you fix the migration and run `migrate:run` again from a clean slate. A revert works the same way: `down()` and the `DELETE` of the row commit or roll back together.

Inside the transaction, `context.query()` and the helpers on `context.driver` run on the one connection the transaction holds, not through the query runner the runner was constructed with. The [hooks](#migration-hooks) run outside it: `beforeEach` before `BEGIN`, `afterEach` after `COMMIT`, `onError` after `ROLLBACK`.

### MySQL and MariaDB

MySQL commits each schema change as it runs, so no transaction can take back a `CREATE TABLE` or an `ALTER TABLE`. Migrations there run one statement at a time. When one fails part-way, the error says what stayed applied:

```
Unknown data type: 'NO_SUCH_TYPE'. It ran outside a transaction (MySQL commits each schema change as it runs), so what it ran before failing stays applied, including these 2 statements from context.query:
  CREATE TABLE `orders` (`id` INT PRIMARY KEY, `total` INT)
  ALTER TABLE `orders` ADD COLUMN `note` VARCHAR(20) NOT NULL DEFAULT 'x'
```

Undo those statements by hand, or make the migration skip what already exists, before you run it again. The list covers `context.query()` only: whatever a `context.driver` helper ran is applied as well.

A migration that only changes data (`INSERT`, `UPDATE`, `DELETE`) can be made atomic on MySQL too, with `transaction = true`.

### Running a Migration Outside a Transaction

Some statements cannot run in a transaction. Give a migration that uses them `transaction = false` (a field or a getter), and the runner sends its statements one at a time, each committing as it runs:

```typescript
export class AddEmailIndex extends Migration {
  readonly transaction = false;

  async up(context: MigrationContext) {
    await context.query(`CREATE INDEX CONCURRENTLY "idx_users_email" ON "users" ("email")`);
  }

  async down(context: MigrationContext) {
    await context.query(`DROP INDEX CONCURRENTLY "idx_users_email"`);
  }
}
```

| Statement | What happens in a transaction |
|-----------|-------------------------------|
| PostgreSQL `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY`, `VACUUM`; `ALTER TYPE ... ADD VALUE` on PostgreSQL 11 and older | PostgreSQL rejects it ("cannot run inside a transaction block"). The migration rolls back, and the runner's error tells you to set `transaction = false`. |
| PostgreSQL: using an enum value that `ALTER TYPE ... ADD VALUE` added in the same migration | The new value cannot be used until the transaction that added it commits ("unsafe use of new value"). Move the statements that use it to the next migration, or set `transaction = false`. |
| SQLite `PRAGMA foreign_keys = OFF` / `ON` | SQLite ignores it inside a transaction, so a table rebuild that turns foreign keys off would keep them on, and dropping the old table would run the `ON DELETE` actions of every table that references it. The runner refuses the statement inside a transaction and applies nothing. Use `PRAGMA defer_foreign_keys = ON` in the transaction, or set `transaction = false`. |

Left unset, `transaction` follows the database: PostgreSQL and SQLite run the migration in a transaction, MySQL does not. `transaction = true` on a driver that cannot open one fails the migration before it runs anything.

---

## Running Migrations

There are two ways to run migrations: the built-in **CLI** (simplest) and the **programmatic API** (for custom setups).

### Using the Built-in CLI (Recommended)

Stingerloom ships with a CLI executable that reads your config file and runs migrations directly from the terminal.

```bash
# Run all pending migrations
npx stingerloom migrate:run

# Roll back the last migration
npx stingerloom migrate:rollback

# Show executed and pending migrations
npx stingerloom migrate:status

# Auto-generate a migration from schema diff (see below)
npx stingerloom migrate:generate

# Apply every migration to an empty database, compare it with the entities, then revert
npx stingerloom migrate:check --shadow-database mydb_check
```

#### Config File

The CLI auto-detects a config file in the project root. It searches for these filenames in order:

1. `stingerloom.config.ts`
2. `stingerloom.config.js`
3. `stingerloom.config.mjs` / `stingerloom.config.cjs`
4. `ormconfig.ts`
5. `ormconfig.js`
6. `ormconfig.mjs` / `ormconfig.cjs`

```typescript
// stingerloom.config.ts
import { User } from "./src/entities/user.entity";
import { Post } from "./src/entities/post.entity";
import { CreateUsersTable } from "./migrations/001_CreateUsersTable";
import { AddPhoneToUsers } from "./migrations/002_AddPhoneToUsers";

export default {
  connection: {
    type: "postgres",
    host: "localhost",
    port: 5432,
    username: "postgres",
    password: "password",
    database: "mydb",
    entities: [User, Post],
  },
  migrations: [
    new CreateUsersTable(),
    new AddPhoneToUsers(),
  ],
};
```

You can override the config path and set options with CLI flags:

```bash
npx stingerloom migrate:run --config ./config/prod.config.ts
npx stingerloom migrate:generate --output ./src/migrations --name AddEmailIndex
```

| Flag | Description |
|------|-------------|
| `--config <path>` | Path to config file (default: auto-detect) |
| `--output <dir>` | Output directory for generated migrations (default: `./migrations`) |
| `--name <suffix>` | Migration name suffix for generated file |
| `--shadow-database <name>` | Empty database for `migrate:check` (see [migrate:check](./cli.md#migrate-check)) |
| `--help` | Show help message |

> The CLI supports TypeScript config files natively via `ts-node` or `tsx`. If neither is installed, use `.js` config files.

### Concurrent Safety with Advisory Locks

When multiple servers start at the same time (common in Kubernetes deployments), they might try to run migrations simultaneously. This could cause duplicate table creation errors or worse.

Stingerloom prevents this with **advisory locks**. Before running any migration, the runner acquires a database-level lock:

```
Server A: acquireAdvisoryLock("stingerloom_migration_lock") -> acquired!
Server B: acquireAdvisoryLock("stingerloom_migration_lock") -> waiting...
Server A: runs migrations, releases lock
Server B: acquireAdvisoryLock("stingerloom_migration_lock") -> acquired!
Server B: checks __migrations table, finds nothing pending, exits
```

If the lock cannot be acquired within the timeout (default: 10 seconds), the runner throws an `AdvisoryLockError`. Only an elapsed timeout is reported that way: any other failure while acquiring the lock (a dropped connection, a cancelled backend, MySQL's `GET_LOCK` reporting an error) is thrown as itself. [Listening for Errors](#listening-for-errors) shows how to tell the two apart.

The lock belongs to a database session, so the runner keeps one pooled connection for the whole run and releases the lock on that connection; the migrations' statements use the rest of the pool. With a pool of one, the lock is taken on the single connection every statement shares, which still keeps other processes out but cannot keep a second runner in the same process out — run migrations from application code with a pool of at least two.

SQLite has no advisory locks, and several processes can open one database file. The SQLite driver holds the lock in a file of its own beside the database instead: `app.db-stingerloom_migration_lock` for a database at `app.db`, and `app.db-stingerloom_seed_lock` for the lock a tracking [`SeederRunner`](./seeding.md) takes. It opens that file as a database and holds an exclusive transaction on it, which SQLite grants to one connection at a time in any process. The operating system releases the lock when the process exits, so a deploy that crashed leaves no lock behind. The file stays after the lock is released. Leave it in place: deleting it while another process waits on it lets two processes hold the lock at once. The database's directory must be writable for the file to be created, as it already must be for SQLite's `-wal` and `-journal` files. An in-memory database (`:memory:`) is open in one process only, so it takes no lock.

### Using MigrationCli (Programmatic)

For more control, create a custom migration script. This is useful when your config comes from environment variables or you need custom logic before/after migrations.

```typescript
// src/migrate.ts
import { MigrationCli } from "@stingerloom/orm";
import { CreateUsersTable } from "./migrations/001_CreateUsersTable";
import { AddPhoneToUsers } from "./migrations/002_AddPhoneToUsers";
import { AddEmailIndex } from "./migrations/003_AddEmailIndex";

const migrations = [
  new CreateUsersTable(),
  new AddPhoneToUsers(),
  new AddEmailIndex(),
];

const cli = new MigrationCli(migrations, {
  type: "postgres",
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? "postgres",
  password: process.env.DB_PASS ?? "password",
  database: process.env.DB_NAME ?? "mydb",
  entities: [],
});

async function main() {
  await cli.connect();

  const command = process.argv[2]; // "migrate:run" | "migrate:rollback" | "migrate:status"
  try {
    const result = await cli.execute(command as any);
    console.log(result);
  } finally {
    await cli.close();
  }
}

main().catch(console.error);
```

Register scripts in package.json for convenience:

```json
{
  "scripts": {
    "migrate:run": "ts-node ./src/migrate.ts migrate:run",
    "migrate:rollback": "ts-node ./src/migrate.ts migrate:rollback",
    "migrate:status": "ts-node ./src/migrate.ts migrate:status",
    "migrate:generate": "ts-node ./src/migrate.ts migrate:generate"
  }
}
```

---

## Checking Migration Results

Each migration returns a result object that tells you whether it succeeded or failed:

```typescript
const results = await cli.migrateRun();

for (const result of results) {
  if (result.success) {
    console.log(`[OK] ${result.name}`);
  } else {
    console.error(`[FAIL] ${result.name}: ${result.error}`);
  }
}
```

If a migration fails, the runner stops immediately -- it does not attempt to run subsequent migrations, because they likely depend on the one that failed. On PostgreSQL and SQLite the failed migration has been rolled back; on MySQL, `result.error` lists the statements that stayed applied (see [Migrations Run in a Transaction](#migrations-run-in-a-transaction)).

---

## Listening for Errors

`runner.on("error", listener)` receives every failure while a runner applies or reverts migrations, in one place. That includes the failures a result never shows, because the method throws them: an `AdvisoryLockError` when another process holds the lock, a `__migrations` table that cannot be created or read, a `beforeAll` / `afterAll` / `onError` hook that throws. The runner still throws those and still returns failed results; the listener hears about them as well.

```typescript
import {
  AdvisoryLockError,
  OrmError,
  OrmErrorCode,
  PostgresMigrationRunner,
} from "@stingerloom/orm";

const runner = new PostgresMigrationRunner(migrations, em.getDriver()!, queryRunner);

runner.on("error", async ({ error, direction, migration }) => {
  if (error instanceof AdvisoryLockError) {
    // Another process is migrating. It applies the same migrations, so there is nothing to fix.
    console.warn(`Skipped migrate (${direction}): ${error.message}`);
    return;
  }
  if (error instanceof OrmError && error.code === OrmErrorCode.MIGRATION_NOT_FOUND) {
    // The database recorded a migration this build does not ship: an older build is rolling back.
  }
  await notifySlack(`Migration ${migration ?? "run"} failed (${direction}): ${error.message}`);
});

try {
  const results = await runner.runAll();
  if (results.some((r) => !r.success)) process.exitCode = 1;
} catch (e) {
  // The listener has already reported it. A held lock is not a failure of this process.
  if (!(e instanceof AdvisoryLockError)) process.exitCode = 1;
}
```

The listener receives one object:

| Field | Value |
|-------|-------|
| `error` | The failure as it was raised. A dropped connection while taking the lock arrives as the driver's error, not as an `AdvisoryLockError` |
| `direction` | `"up"` from `runAll()`, `run()` and `runUp()`; `"down"` from `rollback()`, `revertLast()` and `runDown()` |
| `migration` | The name of the migration whose failed result reports the error; `undefined` when the method throws it |

What each failure does:

| Failure | `error` | The method | `migration` |
|---------|---------|------------|-------------|
| The lock is not acquired within `lockTimeoutMs` | `AdvisoryLockError` (`ORM_ADVISORY_LOCK_FAILED`) | Throws it | `undefined` |
| Taking or releasing the lock raises an error, the `__migrations` table cannot be created or read, `beforeAll` / `afterAll` / `onError` throws | The error as it was raised | Throws it | `undefined` |
| A migration's `up()` / `down()` fails, its `beforeEach` / `afterEach` throws, or its tracking row cannot be written or deleted | The error as it was raised | Returns `{ success: false }` | Its name |
| `rollback()` / `revertLast()` meets a recorded migration the runner was not given | `OrmError` (`ORM_MIGRATION_NOT_FOUND`) | Returns `{ success: false }` | Its name |

The runner awaits each listener in the order they were added before it throws or moves on, so a notification finishes before `runAll()` settles. While `runAll()`, `run()`, `rollback()` or `revertLast()` runs, the runner holds the migration lock until the listener returns. A listener that throws is logged as a warning: it does not replace the error, and the listeners after it still run. `runner.once("error", listener)` listens to the next error only, and `runner.off("error", listener)` removes a listener added either way.

The `onError` [hook](#migration-hooks) still fires, with the `Migration` and its context, but only when a migration fails. The listener also receives the failures that belong to no migration.

[`MigrationCli`](#using-migrationcli-programmatic) has the same `on`, `once` and `off`. They receive the errors of the runner that `connect()` creates, while `migrate:run` or `migrate:rollback` runs. A listener added before `connect()` receives them as well:

```typescript
const cli = new MigrationCli(migrations, options);
cli.on("error", async ({ error, direction, migration }) => {
  if (error instanceof AdvisoryLockError) return;
  await notifySlack(`Migration ${migration ?? "run"} failed (${direction}): ${error.message}`);
});
await cli.connect();
await cli.execute("migrate:run");
```

The `stingerloom` CLI takes no listener. When a command fails, it prints each error and exits with code 1, so a script that runs it reads the exit code.

---

## File Naming Convention

Migrations are executed in the order they are registered in the array. Use sequence numbers in filenames to make the order obvious:

```
migrations/
├── 001_CreateUsersTable.ts
├── 002_CreatePostsTable.ts
├── 003_AddPhoneToUsers.ts
├── 004_AddEmailIndex.ts
└── 005_SeedRoles.ts
```

---

## Schema Diff -- Automatic Migration Generation

Writing migration files by hand is fine for simple changes, but tedious for complex ones. Schema Diff automates this by comparing your entity definitions against the actual database schema and generating the necessary migration code.

### How Schema Diff Works, Step by Step

Here is what happens inside `SchemaDiff.diff()`:

**Step 1: Read your entity definitions.** The diff engine uses `reflect-metadata` to extract every `@Entity` class and its `@Column` definitions -- table names, column names, types, lengths, and nullability.

**Step 2: Query the real database.** It runs an `information_schema` query to discover what tables and columns actually exist:

```sql
-- PostgreSQL
SELECT column_name, data_type, is_nullable, character_maximum_length
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'users';

-- MySQL
SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, CHARACTER_MAXIMUM_LENGTH
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users';
```

**Step 3: Compare.** For each entity, it checks:
- Does the table exist in the database? If not, it goes into `addTables`.
- For each column in the entity, does it exist in the database? If not, it goes into `addColumns`.
- For each column in the database, does it exist in the entity? If not, it goes into `dropColumns`.
- If both exist, do the types and lengths match? If not, it goes into `alterColumns`.

**Step 4: Detect renames.** Before finalizing, the engine looks for column renames it can prove -- an explicit `renamedFrom`, or an add/drop pair whose names read as the same column. Anything less certain is reported as a rename candidate (explained below).

**Step 5: Generate migration code.** The `SchemaDiffMigrationGenerator` takes the diff result and produces a migration class with the appropriate `up()` and `down()` methods.

### Using the CLI

The simplest way to generate a migration:

```bash
npx stingerloom migrate:generate
```

This will:
1. Connect to the database using your config.
2. Check the relations of the configured entities the way `register()` checks them when `synchronize` builds the schema. A relation `register()` would reject, such as a foreign key to part of a composite primary key, stops the command with a `SCHEMA_ERROR`, and no file is written.
3. Run `SchemaDiff.diff()` against all registered entities.
4. If differences are found, generate a timestamped migration file.
5. If the schema is already in sync, print "No schema changes" and exit.

### Using the Programmatic API

```typescript
import { SchemaDiff, SchemaDiffMigrationGenerator } from "@stingerloom/orm";

// Step 1: Compare entity definitions with the live database
const schemaDiff = new SchemaDiff();
const diff = await schemaDiff.diff(
  [User, Post, Comment],   // your entity classes
  queryRunner,              // something with a .query() method
  "postgres",               // dialect: "postgres" | "mysql" | "sqlite"
  undefined,                // PostgreSQL schema (default: "public")
  {                         // what migrate:generate turns on; without it, only tables and columns
    detectIndexes: true,
    detectForeignKeys: true,
    detectDefaults: true,
    detectJoinTables: true,
    detectTableRebuilds: true,   // SQLite
  },
);

console.log(diff.addTables);      // ["comment"]
console.log(diff.dropTables);     // []
console.log(diff.addColumns);     // [{ tableName: "users", columnName: "phone", ... }]
console.log(diff.renamedColumns); // [{ tableName: "users", oldColumnName: "phone", newColumnName: "mobile", ... }]

// Step 2: Generate migration code from the diff
const generator = new SchemaDiffMigrationGenerator();
if (generator.dryRun(diff, "postgres").up.length === 0) {
  console.log("No schema changes");
  return;
}

const content = generator.generate(diff, "postgres");
await generator.save(content, "./migrations");
```

::: warning SQLite column changes
SQLite cannot `ALTER` a column's type, nullability or default, or add or change a foreign key. With `detectTableRebuilds`, which `migrate:generate` turns on, the diff lists each table that needs such a change in `rebuildTables`, and the generator recreates it (see [Recreating a SQLite Table](#recreating-a-sqlite-table)). A diff that has such a change but no `rebuildTables` entry for its table makes `generate()` and `dryRun()` throw `ORM_UNSUPPORTED_OPERATION` listing the affected columns, instead of emitting a migration that silently skips them.
:::

### Example: Adding a Column

You add a `phone` column to the User entity:

```typescript
@Entity()
class User {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "varchar", length: 100 })
  name!: string;

  @Column({ type: "varchar", length: 20 })  // NEW
  phone!: string;
}
```

Running `migrate:generate` detects that `phone` exists in the entity but not in the database, and produces:

```typescript
class SchemaDiff_1708000000000 extends Migration {
  async up(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" ADD COLUMN "phone" VARCHAR(20) NULL`
    );
  }
  async down(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" DROP COLUMN "phone"`
    );
  }
}
```

### Column Rename Detection

When you rename a column, the naive approach sees a "drop" and an "add" -- the old name disappeared and a new name appeared. Schema Diff tries to recognize the rename instead, so the data stays. But a rename and a column *replacement* produce exactly the same pair, and guessing wrong is worse than not guessing: the dropped column's rows end up under the new name. So the engine only renames when it is sure.

Here is how it decides, per table:

1. Gather the columns that would be **dropped** (in the DB, not in the entity) and the ones that would be **added** (in the entity, not in the DB).
2. Pair up anything the entity declared with `@Column({ renamedFrom })`. An explicit hint always wins.
3. For the rest, keep only pairs with a **compatible type**, with the same length and precision as the database where the entity declares them. A `varchar` without a length counts as 255.
4. Rename such a pair when the two names **read as the same column** and neither side has another equally plausible partner.
5. Report the other pairs step 3 kept as **rename candidates**. Every column that was not renamed is dropped and added as declared.

Two names read as the same column when they are equal apart from case and separators (`user_name` -> `userName`), when one contains the other (`name` -> `fullName`, `legacyNote` -> `note`), or when they are within a small edit distance (`recieved_at` -> `received_at`). Unrelated names -- `legacyNote` -> `bio`, `createdAt` -> `updatedAt` -- are not renamed.

For a name change the engine recognizes:

```typescript
// Before
@Column({ type: "varchar", length: 20 })
phone!: string;

// After
@Column({ type: "varchar", length: 20 })
phoneNumber!: string;
```

The diff engine sees:
- Dropped: `phone` (type: VARCHAR(20))
- Added: `phoneNumber` (type: VARCHAR(20))
- Same table, compatible type, the names read as one column -- this is a rename.

The generated migration uses `RENAME COLUMN` instead of `DROP` + `ADD`:

```typescript
class SchemaDiff_1708000000000 extends Migration {
  async up(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" RENAME COLUMN "phone" TO "phoneNumber"`
    );
  }
  async down(context: MigrationContext) {
    await context.query(
      `ALTER TABLE "users" RENAME COLUMN "phoneNumber" TO "phone"`
    );
  }
}
```

When a column's nullability or another part of its definition changes along with its name, the `RENAME COLUMN` runs first and the other changes follow on the new name. SQLite is the exception: `synchronize` only renames and warns about the rest, and `migrate:generate` writes a migration that [recreates the table](#recreating-a-sqlite-table).

> **Warning** A new length or precision is different. The pair is then not recognized by its names, so the column is dropped and added, and its values are lost. Declare `renamedFrom` to keep them.

PostgreSQL treats names that differ only in case as different columns, so there changing the case is a rename too.

#### Renaming to an unrelated name: `renamedFrom`

When the new name says nothing about the old one, tell the ORM:

```typescript
@Column({ type: "varchar", length: 100, renamedFrom: "legacyNote" })
bio!: string;
```

`renamedFrom` names the **DB column** the values come from. With it, synchronize and `migrate:generate` emit a `RENAME COLUMN`; without it they add `bio` empty and drop `legacyNote`, which is what the entity literally declares. The option is inert once no column of that name exists, so you can drop it after the rename has shipped everywhere. The same option exists on `defineEntity` (`t.varchar(100).renamedFrom("legacyNote")`) and on `EntitySchema` columns (`renamedFrom: "legacyNote"`).

#### What a refused rename looks like

`synchronize` logs one warning per pair before applying the drop + add:

```
[sync] profile.bio is being added while the dropped column "legacyNote" has the
same type but an unrelated name. Treating it as a new column: nothing is copied
from legacyNote. If it is a rename, declare
@Column({ renamedFrom: "legacyNote" }) (or write a migration) before this sync runs.
```

`migrate:generate` writes the ADD/DROP it decided on, followed by the rename as a commented-out alternative:

```typescript
// POSSIBLE RENAME (name differs from the dropped legacyNote) -- uncomment INSTEAD of the ADD/DROP pair above if this is a rename:
// await query(`ALTER TABLE "profile" RENAME COLUMN "legacyNote" TO "bio"`)
```

The refused pairs are on the diff result too, as `renameCandidates`, each with the added column, the dropped columns that fit it (best match first), and a `reason` of `"ambiguous"` (several fit) or `"dissimilar-names"` (one fits by type only).

> A rename is subject to `synchronize.failOnDestructiveChange`: with that flag on, synchronize refuses to rename and throws `ORM_SCHEMA_SYNC_DESTRUCTIVE_CHANGE` rather than move data at boot.

> Schema Diff detects new tables, and additions, deletions and renames of columns. `migrate:generate` also compares indexes, foreign keys, defaults and join tables. Column type changes (e.g., changing VARCHAR to TEXT) are detected as `alterColumns` in the diff result. `synchronize: true` and `migrate:generate` turn them into SQL, so check first that the existing values fit the new type. On SQLite, `synchronize` logs a warning and skips them.

### ENUM Value Synchronization (PostgreSQL)

Most schema changes -- adding a column, renaming a table -- happen at the **table level**. But PostgreSQL has an unusual feature: ENUM types are **separate database objects** that live outside any table. When you define a column with `@Column({ type: "enum", enumValues: ["admin", "user"] })`, PostgreSQL creates a named type (like `users_role_enum`) and the column references that type.

Here's the problem. Suppose you add a new role:

```typescript
@Column({
  type: "enum",
  enumValues: ["admin", "user", "moderator"],  // "moderator" is new
})
role!: string;
```

A regular `ALTER TABLE` can't detect this change. The column type is still `users_role_enum` -- it hasn't changed. What changed is the **enum type definition itself**, which is a different database object. Without auto-sync, you'd have to manually write:

```sql
ALTER TYPE "users_role_enum" ADD VALUE IF NOT EXISTS 'moderator';
```

SchemaDiff now handles this automatically for PostgreSQL.

> **Hint** `synchronize` applies the same two operations at boot without going through a migration file -- it creates missing enum types and appends missing values. See [Configuration](./configuration.md#postgresql-enum-types).

**How it works.** During the diff step, after comparing tables and columns, SchemaDiff runs an additional check for PostgreSQL enum types:

1. For each `@Column({ type: "enum" })` in your entities, it finds the enum type the column uses and reads its current values from `pg_enum` and `pg_type` in the database. A column that does not exist yet, or is not an enum yet, gets the declared type: `enumName`, or `{tableName}_{columnName}_enum` when it is omitted.
2. It compares the values in your entity definition against the values in the database. When several columns use the same type, it first merges the values they declare.
3. New values go into `addValues`. Removed values go into `removeValues`.

The result is stored in the `enumChanges` array of the diff:

```typescript
interface EnumChange {
  enumName: string;        // e.g. "users_role_enum"
  addValues: string[];     // values to add
  addBefore?: Record<string, string>; // added value -> the existing value it goes before
  removeValues: string[];  // values that were removed
  isNew: boolean;          // true if the entire enum type needs to be created
}
```

**Generated migration -- adding a value:**

When you add `"moderator"` to your enum, the migration generator produces:

```typescript
class AutoMigration_1708000000000 extends Migration {
  async up({ query }: MigrationContext): Promise<void> {
    await query(`ALTER TYPE "users_role_enum" ADD VALUE IF NOT EXISTS 'moderator'`);
  }

  async down({ query }: MigrationContext): Promise<void> {
    // WARNING: Cannot reverse ALTER TYPE ADD VALUE for "users_role_enum".
    // Recreate the type manually if needed.
  }
}
```

The `IF NOT EXISTS` clause makes this safe to run multiple times -- if the value already exists, PostgreSQL silently skips it.

PostgreSQL sorts an enum column by the order of the type's values. A value that you add before an existing one in `enumValues` therefore gets a `BEFORE` clause, so `ORDER BY` keeps following the declared order:

```sql
ALTER TYPE "users_role_enum" ADD VALUE IF NOT EXISTS 'editor' BEFORE 'user';
```

**Renamed columns.** PostgreSQL keeps a column's enum type when the column is renamed, so a renamed `role` still uses `users_role_enum`. New values are added to that type. The same goes for a column whose `enumName` you change: neither `synchronize` nor `migrate:generate` renames the type or moves the column to another one. To rename the type, write `ALTER TYPE ... RENAME TO ...` in a migration.

**Generated migration -- removing a value:**

PostgreSQL has a fundamental limitation: you **cannot remove a value from an existing enum type**. The only way is to drop and recreate the entire type, which requires updating every column that references it. The migration generator acknowledges this with a warning comment instead of generating unsafe DDL:

```sql
-- WARNING: Cannot remove enum values from "users_role_enum": guest.
-- Recreate the type manually if needed.
```

This is intentionally cautious. Dropping and recreating an enum type is a multi-step operation that can fail if any row contains the removed value. It's safer as a manual migration where you control the process.

**What about MySQL?**

MySQL keeps the values in the column's own type (`role ENUM('admin','user','moderator')`), so a changed value list is a change to the column. The diff reads the list from `information_schema.COLUMNS.COLUMN_TYPE`, and both `migrate:generate` and `synchronize` restate the column with `MODIFY COLUMN`:

```sql
ALTER TABLE `users` MODIFY COLUMN `role` ENUM('admin','user','moderator') NOT NULL;
```

The order of the values counts too: it is the order `ORDER BY` sorts the column in, so a reordered list is applied as well. Removing a value narrows the column. Rows that hold the removed value make the statement fail in strict SQL mode, and without strict mode they are set to `''`. `synchronize.failOnDestructiveChange` refuses such a change, and `"safe"` mode skips it like every other ALTER. The generated `down()` restores the previous list.

### Recreating a SQLite Table

SQLite's `ALTER TABLE` cannot change a column's type, nullability or default, and cannot add a foreign key to a table or change one. For a table that needs such a change, `migrate:generate` writes a migration that recreates the table, the way [SQLite's documentation](https://www.sqlite.org/lang_altertable.html#otheralter) describes:

1. Create the new table, as the entity declares it, under a temporary name.
2. Copy the rows column by column. A renamed column is copied from its old name, and a column the migration adds takes its default.
3. Drop the old table, and give the new one its name.
4. Create the table's indexes and triggers again.

The rebuild makes every other change the migration has for that table too, such as added columns and new indexes.

What the table has and the entity does not declare comes along: columns, with their type, NOT NULL and default; foreign keys, except one the naming strategy named that a relation replaced by referencing another table; UNIQUE constraints; indexes and triggers. Views are dropped before the tables are recreated and created again after, because SQLite cannot rename a table while a view refers to it. A CHECK constraint or COLLATE clause written by hand into the table definition does not come along. The migration file says so in a comment, so you can add it to the new CREATE TABLE.

The tables that reference the recreated table need foreign keys off: with them on, dropping the old table runs their `ON DELETE` actions, and a `CASCADE` deletes their rows. SQLite turns foreign keys off only outside a transaction, so the generated migration sets `transaction = false` and opens its own:

```typescript
export class AutoMigration_1797075309436 extends Migration {
  readonly transaction = false;

  async up({ query }: MigrationContext): Promise<void> {
    const [{ foreign_keys: foreignKeys }] = await query(`PRAGMA foreign_keys`);
    await query(`PRAGMA foreign_keys = OFF`);
    try {
      await query(`BEGIN`);
      try {
        // ... the statements that recreate the tables
        const violations = await query(`PRAGMA foreign_key_check`);
        if (violations.length > 0) {
          throw new Error(`Rows point at no row through a foreign key: ${JSON.stringify(violations)}`);
        }
        await query(`COMMIT`);
      } catch (error) {
        await query(`ROLLBACK`);
        throw error;
      }
    } finally {
      await query(`PRAGMA foreign_keys = ${foreignKeys}`);
    }
  }
}
```

The whole migration rolls back when a row does not fit the new table, such as a NULL in a column that becomes NOT NULL. It also rolls back when `PRAGMA foreign_key_check` finds a row whose foreign key points at no row. That check covers the whole database, so a row that already pointed at nothing before the migration fails it too. The runner writes the migration's row in `__migrations` after the commit (see [Running a Migration Outside a Transaction](#running-a-migration-outside-a-transaction)).

The generated `down()` recreates the table from the CREATE TABLE statement the database had, with the indexes and triggers it had.

`synchronize` does not recreate tables. It skips these changes with a warning.

### What the Schema Diff Does Not Compare

A table that does not exist yet is created in full, by `synchronize` and by a generated migration alike: its columns, the foreign key column of every relation, its indexes and foreign key constraints, and the join tables of its `@ManyToMany` relations. The generated `down()` drops the same things in reverse.

On a table that already exists, the diff compares columns: their presence, type, length, precision and nullability, plus renames, generated columns and enum values. Both also create the indexes and foreign key constraints an entity adds. `migrate:generate` also drops the indexes an entity removed or redefined, sets the column defaults an entity changed, and replaces the foreign key constraints whose `onDelete` / `onUpdate` or referenced table an entity changed. On SQLite it recreates a table for the changes SQLite cannot make in place (see [Recreating a SQLite Table](#recreating-a-sqlite-table)). Everything else in the table below stays as it is in the database. Both were measured on PostgreSQL, MariaDB and SQLite:

| Change to an existing table | `synchronize` | `migrate:generate` |
|-----------------------------|---------------|--------------------|
| Column added or dropped, or its type, length or nullability changed | Applied (as the mode allows) | Generated -- on SQLite, a type or nullability change recreates the table |
| Column renamed (`renamedFrom`, or a matching name) | Applied | Generated |
| `@ComputedColumn` added | Applied | Generated |
| PostgreSQL enum value added | Applied | Generated |
| MySQL / MariaDB `ENUM` values added, removed or reordered | Applied (as the mode allows) | Generated |
| `@Index`, `@UniqueIndex`, class-level `@Index([...])` or `@FullTextIndex` added | Created | Generated |
| `@JsonIndex` added (PostgreSQL) | Created | Generated |
| Relation added (`@ManyToOne`, owning `@OneToOne`) | Column and constraint created, and an owning `@OneToOne`'s unique index -- SQLite: column and index only, it cannot add a constraint to an existing table | Generated, constraint included -- on SQLite the table is recreated for it |
| `@ManyToMany` added (the join table does not exist) | Join table created | Generated |
| Relation removed | Column dropped on PostgreSQL; on MySQL / MariaDB and SQLite the drop fails with a warning, because the constraint still uses the column | `DROP COLUMN` written commented out |
| Index or unique index removed from the entity | **Left in place** | `DROP INDEX` generated when the naming strategy named it; an index named by hand is left alone |
| Index redefined under the same name with other key columns or uniqueness | **Left as it was** | Dropped and created again |
| Unique index columns changed, name generated | New index created; **the old one stays and is still enforced** | New index generated, the old one dropped |
| Expression index (PostgreSQL full-text, `@JsonIndex`, `@Index([], { expression })`) removed or redefined | Not compared | Not compared |
| An index's `where`, `using` or `include` changed | Not compared | Not compared |
| Column `default` declared or changed, `default: null` included | Not compared | Generated -- on SQLite the table is recreated |
| Column `default` removed from the entity | Left in place | Left in place |
| Relation `onDelete` / `onUpdate` changed | Not compared | Constraint dropped and added again -- on SQLite the table is recreated |
| Relation references another table | New constraint created; **the old one stays and is still enforced** -- SQLite: only the old one | The old constraint is dropped and the new one added -- on SQLite the table is recreated |
| Relation references another column of the same table | **Constraint left as it was** | Constraint dropped and added again -- on SQLite the table is recreated |
| `precision` or `scale` removed from a `decimal` column in the entity | Not compared | Not compared |
| `@ComputedColumn` expression changed | Not compared | Not compared |
| Primary key on other columns, or a key made auto-increment | Left as it was, with a warning | Left as it was, with a warning |
| Entity removed | Table kept | Table kept |

MariaDB stores a JSON column as a `longtext` with a `json_valid()` check, and the diff reads such a column as JSON. An entity that declares it `text` or `longtext` therefore differs from it, as on MySQL. Applying the change removes the check, and `synchronize.failOnDestructiveChange` does not refuse it.

MySQL / MariaDB refuse to change the type of a column that a foreign key uses. When a primary key goes from `int` to `bigint`, so do the join columns that reference it, except one that declares its own type. When both sides of a constraint change together like this, `synchronize` and a generated migration do the following:

1. Drop the foreign key constraint.
2. Change the type of the columns on both sides.
3. Add the constraint again as it was.

Adding a constraint checks every row, which takes time on a large table. If a step fails, `synchronize` puts the columns and the constraints back. A generated migration does not: the statements that ran before the failure stay applied (see [MySQL and MariaDB](#mysql-and-mariadb)).

When only one side changes to another type, the constraint could not be added again. It stays, and the server refuses the change. The other columns that foreign keys join to it keep their types as well.

The columns of a `@ManyToMany` join table have the types of the primary keys they reference, and those of an existing join table change with the keys. A string column that is longer than its key stays as it is, since it holds every key. On PostgreSQL, so does a `text` column, or an integer column wider than its key. When an entity is mapped to the join table, the types that entity declares apply instead.

On SQLite, a join table that already exists stays as it is. When a key it references goes from a number to text, recreate it in a migration you write yourself. Otherwise a key such as `"007"` is stored as `7`, and the foreign key check fails.

An index or a constraint counts as present when the table has one with the same name, the name the [naming strategy](./configuration.md#naming-strategy) gives it. On PostgreSQL the name is compared as the server stores it, cut to 63 bytes.

`migrate:generate` also reads the key columns and uniqueness of each index on the table:

- An index an entity declares by name, but on other key columns or with other uniqueness, is dropped and created again.
- An index no entity declares is dropped only when its name is the one the naming strategy gives an index on its columns. Under the default strategy that is `INDEX_`, `idx_`, `uq_` or `fts_` followed by the table and column names. An index you created by hand under another name stays.
- The generated `down()` creates each dropped index again from the definition the database reported.

`synchronize` drops an index only together with a column that the entity no longer declares. Which ones go depends on the database:

- PostgreSQL itself drops every index that uses the column.
- SQLite refuses to drop a column that an index uses, so `synchronize` drops those indexes first.
- On MySQL / MariaDB, `synchronize` drops the unique indexes over several columns, because the remaining columns need not be unique on their own. A foreign key left without an index gets one on its columns. Any other index stays, without the column.

An index that the entity still declares is then created on its new columns.

In a generated migration, the statements that drop these indexes are commented out like the `DROP COLUMN`. Uncomment them together. The `DROP INDEX` of an index that the naming strategy named is not commented out.

`migrate:generate` also compares the default of each column that declares one with the default the database has:

- A different default is set with `ALTER COLUMN ... SET DEFAULT`, and the generated `down()` sets the previous one again.
- `default: null` drops the column's default.
- A column that declares no default is not compared. A default the database has without the entity declaring it stays.
- Primary key and auto-increment columns are not compared.
- SQLite cannot change a column's default in place, so a migration generated there recreates the table.

A server rewrites a default when it stores it: PostgreSQL adds a cast (`'draft'::character varying`) and MariaDB writes `CURRENT_TIMESTAMP` as `current_timestamp()`. The comparison reads a default the way the server stores it. A number matches in any spelling (`1.5`, `1.50`), a boolean matches `1` / `0`, a JSON string matches the same value with other spacing or key order, and an expression matches ignoring case, spaces, outer parentheses and the spellings `now()` / `CURRENT_TIMESTAMP` of the same function. If a server rewrites an expression into a form the comparison does not recognize, every generated migration sets that default again. Declare the expression the way the server reports it to stop that.

`migrate:generate` also compares the `onDelete` and `onUpdate` of each foreign key constraint an entity declares with the actions the constraint has:

- A constraint with other actions is dropped and added again with the declared ones. The generated `down()` adds it back as the database had it.
- A relation that declares no action means `NO ACTION`.
- MySQL / MariaDB check `NO ACTION` and `RESTRICT` the same way, and MariaDB reports a constraint created without actions as `RESTRICT`, so there the two count as one. PostgreSQL checks them at different times, so there they differ.
- SQLite declares foreign keys only in CREATE TABLE, so a migration generated there recreates the table.

When a relation references another table, a constraint to the old table would still require the value of every row to exist there. The generated `up()` drops it before it changes any column and adds the new one at the end, and `down()` does the reverse:

- The old constraint is dropped when an entity declares another one on the same columns, no entity declares the old one, and its name is the one the naming strategy gives it. A constraint named by hand stays, so drop it in the migration yourself.
- The values already in the column have to exist in the new table. If they do not, the database refuses the new constraint. Add the statements that change them to the migration, between the drop and the new constraint. On SQLite, which recreates the table, add them before `PRAGMA foreign_key_check`.
- MySQL / MariaDB commit each of these statements at once, so there the old constraint is gone already when the new one is refused.
- An earlier version left the old constraint in place. The next generated migration drops it if it still has the name the strategy gives its columns. It does not after an earlier version renamed the join column, or on SQLite after a migration recreated the table and the name was lost. Drop such a constraint in the migration yourself.
- On PostgreSQL, a relation that now references a table of the same name in another schema is not noticed. The constraint to the old table stays.

`synchronize` keeps the old constraint in every mode. After such a change, generate a migration instead.

On MySQL / MariaDB, a foreign key constraint needs an index on its column, and the server makes one when the table has none. If a generated migration adds an index that leads with the column of a constraint the table already had, say an index on `(author_id, created_at)` where `author_id` has a foreign key, the server uses that index for the constraint and refuses to drop it. The generated `down()` therefore takes the constraint off, drops the index and adds the constraint back, which gives it its own index again. When a generated migration drops an index such a constraint uses, `up()` does the same around the drop.

Neither `synchronize` nor `migrate:generate` changes the primary key of an existing table. Every foreign key that references the key would have to go first, and the rows may hold values the new key refuses. So both leave the key and log a warning when it is on other columns than the entity declares:

```
WARN [SchemaRegistrar] [sync] The primary key of "orders" is on (id) in the database, and Order declares it on (id, region). Neither synchronize nor migrate:generate changes a primary key. Write a migration for it (see docs/migrations.md#what-the-schema-diff-does-not-compare).
```

- A key the entity declares auto-increment is reported when the database does not generate its value. A key with any default counts as generated. The key of a JOINED child, or one on a table with a BEFORE INSERT trigger, is not reported.
- In two cases only `migrate:generate` and `migrate:check` warn about the columns: when the database's key has every declared column and others too, as a partitioned table's has to, and when it is on other columns and the declared ones have a unique index. In both, rows with different declared keys can be saved.
- The order of the key columns is not compared.
- A table without a primary key is not reported, because an entity may be mapped to a view.
- On SQLite, a migration that recreates the table for another change creates it with the declared key.

A column added to an existing table gets its declared `default`, as it would in CREATE TABLE, so the rows already there take that value. Without one, a NOT NULL text, number or boolean column is backfilled with `''`, `0` or `FALSE`, and any other NOT NULL column (a date, an enum, JSON) is added nullable with a warning. SQLite cannot add a column with an expression default such as `"(CURRENT_TIMESTAMP)"`. There the column is added without it, and a warning names it.

On MySQL / MariaDB, a column is altered with `MODIFY COLUMN`, which replaces the whole column definition. `synchronize` and `migrate:generate` therefore repeat the parts that do not change:

- The declared `default`. When it differs from the one in the database, the statement writes the declared one.
- The default of a column that declares none.
- `AUTO_INCREMENT`, `ON UPDATE CURRENT_TIMESTAMP`, `INVISIBLE`, the comment, a collation other than the table's, and on MariaDB a `CHECK` written in the column's definition. The `json_valid()` check of a JSON column is the exception: it belongs to the type and goes with it.
- The type, when only the nullability changes. A `decimal(20,6)` column that the entity declares as `decimal` keeps its precision and scale.

A default that no entity declares may not suit a type of another kind, for example when a `varchar` becomes an `int`. `synchronize` removes it whenever the kind changes. A generated migration keeps it, so take it out of the statement if the new type does not accept it. Numeric types are one kind, and so are `char` and `varchar`, the `text` types, and `datetime` and `timestamp`.

On MySQL / MariaDB the generated `down()` restores the previous definition.

On PostgreSQL, a serial key changed from `int` to `bigint` also gets `ALTER SEQUENCE ... AS BIGINT`. Without it the sequence stops at 2147483647.

On PostgreSQL, changing a `varchar` or `text` column to another type, such as `int`, `uuid`, `jsonb` or an enum, needs a `USING` expression. So does a change between `int` and `boolean`. `synchronize` and `migrate:generate` write it:

- The column's default is dropped before the change, and the declared `default` is set after it. A default that no entity declares is not set again. A key that the database generates is the exception: a `@PrimaryGeneratedColumn("uuid")` column gets `gen_random_uuid()`, or `uuid_generate_v4()` if its default used that, and an auto-increment key gets the `nextval()` of its sequence again if it had one. The generated `down()` restores the previous default.
- If one value does not fit the new type, the statement fails and the table stays as it was. That is the case for `'abc'` in a column that becomes `int`, or `2` in an `int` column that becomes `boolean`. By default `synchronize` logs the error as a warning and goes on with the boot.
- A value can fit and still lose a part the new type does not hold. Text that becomes a `decimal` is rounded to its scale, and text that becomes a `timestamp` loses its time zone.
- `failOnDestructiveChange: true` makes `synchronize` refuse every conversion that needs `USING`, except `boolean` to `int`.

The ORM writes no `USING` for some changes, such as `int` to `uuid` or `text` to `bytea`. PostgreSQL refuses them, so write a migration by hand.

On PostgreSQL the generated `down()` changes the column back to its previous type, with its length or precision.

A restart after an edit that the diff does not compare would look like a successful sync, so both say so. When a table already existed, `synchronize` logs one line per boot listing the kinds your entities can run into -- a default is only listed when some column declares one, and so on:

```
INFO [SchemaRegistrar] [sync] synchronize does not apply these to existing tables: changed column defaults, removed or redefined indexes. Write a migration for them (see docs/migrations.md#what-the-schema-diff-does-not-compare).
```

`migrate:generate` logs a similar list after it runs: removed column defaults, the index changes it does not compare, and changed computed column expressions. Write those changes as a migration by hand; [Adding an Index](#adding-an-index) shows the shape.

---

## Migration Hooks

The MigrationRunner supports lifecycle hooks for monitoring, logging, and error handling during migration runs.

### Available hooks

```typescript
interface MigrationHooks {
  beforeAll?(context: MigrationContext): Promise<void> | void;
  afterAll?(context: MigrationContext, results: MigrationResult[]): Promise<void> | void;
  beforeEach?(migration: Migration, context: MigrationContext): Promise<void> | void;
  afterEach?(migration: Migration, context: MigrationContext, durationMs: number): Promise<void> | void;
  onError?(migration: Migration, error: Error, context: MigrationContext): Promise<void> | void;
}
```

| Hook | Fires When | Parameters |
|------|------------|------------|
| `beforeAll` | Before the first migration runs | MigrationContext |
| `afterAll` | After all migrations complete | MigrationContext, results array |
| `beforeEach` | Before each individual migration | Migration, MigrationContext |
| `afterEach` | After each successful migration | Migration, MigrationContext, duration in ms |
| `onError` | When a migration fails | Migration, error, MigrationContext |

To also receive failures outside a migration, such as an `AdvisoryLockError`, use an [`"error"` listener](#listening-for-errors).

### Example: Slack notification on failure

`MigrationRunner` is abstract: construct the runner for your dialect -- `MySqlMigrationRunner`, `PostgresMigrationRunner` or `SqliteMigrationRunner`. It takes the migrations, the driver and a query runner (any object with a `query(sql)` method), then the options.

```typescript
import { PostgresMigrationRunner } from "@stingerloom/orm";

const runner = new PostgresMigrationRunner(migrations, em.getDriver()!, queryRunner, {
  hooks: {
    beforeAll(ctx) {
      console.log("Starting migrations...");
    },
    afterEach(migration, ctx, durationMs) {
      console.log(`Completed ${migration.constructor.name} in ${durationMs}ms`);
    },
    onError(migration, error, ctx) {
      notifySlack(`Migration failed: ${migration.constructor.name} -- ${error.message}`);
    },
    afterAll(ctx, results) {
      console.log(`All done. ${results.length} migrations applied.`);
    },
  },
});

await runner.runAll();
```

All hooks can be async (return a Promise) or synchronous. They run outside the migration's transaction, and the `context` they receive sends its statements through the query runner, so a statement a hook runs is not undone when the migration rolls back.

---

## MigrationRunner API

| Method | Description |
|--------|-------------|
| `run(migrations?)` | Execute pending migrations in order |
| `rollback(n?)` | Roll back the last n migrations (default: 1) |
| `status()` | Returns `{ executed: string[], pending: string[] }` |
| `runAll()` | Execute all pending migrations |
| `runUp(migration)` | Apply a single migration |
| `runDown(migration)` | Revert a single migration |
| `revertLast()` | Revert the last migration |
| `getPendingMigrations()` | Return the list of pending migrations |
| `getExecutedMigrations()` | Return the list of executed migrations |
| `on("error", listener)` | Receive each failure while migrations are applied or reverted ([Listening for Errors](#listening-for-errors)) |
| `once("error", listener)` | Receive the next failure only |
| `off("error", listener)` | Remove a listener added with `on()` or `once()` |

---

## Next Steps

- [Configuration](./configuration.md) -- Pooling, timeouts, Read Replica settings
- [Multi-Tenancy](./multi-tenancy.md) -- Automatic schema provisioning per tenant
- [Events & Subscribers](./events.md) -- Lifecycle hooks and entity event system
