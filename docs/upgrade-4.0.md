# Upgrading to 4.0

4.0 reports failures as typed `OrmError`s instead of the driver's own errors, refuses relation declarations the schema cannot build, and closes paths that lost data in `save()` round trips and the write buffer. It also removes the Prisma schema importer. Most applications upgrade by changing the version number, then checking three places: error handlers that read driver error codes, the first `synchronize` against an existing database, and migrations with statements that cannot run in a transaction.

MySQL and MariaDB projects also need `mysql2` 3.23.1 or later ([details](#mysql2-3-23-1-or-later)).

```bash
pnpm add @stingerloom/orm@4
```

## Start here

Five checks find nearly everything this page describes.

1. Run the type checker and your test suite, with logging enabled. A declaration that 4.0 refuses fails `register()` with the reason, and most of the rest shows up as an exception or a warning. The items under [Things that return different results](#things-that-return-different-results) can change without either, so read that section.

   ```bash
   npx tsc --noEmit
   ```

2. Search your error handling for driver error codes and the codes 4.0 merged: `"23505"`, `"23503"`, `1062`, `1452`, `"ER_DUP_ENTRY"`, `"SQLITE_CONSTRAINT`, `"ORM_QUERY_ERROR"`, `"ORM_VALIDATION_ERROR"`, `instanceof Exception`. [Errors](#errors) says what each one becomes.

3. Before the first boot with `synchronize` against an existing database, see what it would change:

   ```typescript
   await em.register({ /* ... */, synchronize: "dry-run" });
   ```

   It logs the column changes of existing tables as SQL without running them. Expect changes for `double` and `t.decimal()` columns, join columns, and MySQL / MariaDB `ENUM` value lists. Indexes are not in this output: a table gets one line, `Would register FKs/indexes for <table>`. [Schema changes](#schema-changes-the-first-synchronize-applies) lists the indexes the first boot creates.

4. Search your migrations for `CONCURRENTLY`, `VACUUM`, `ALTER TYPE ... ADD VALUE`, `PRAGMA foreign_keys` and `BEGIN`. Include the ones already applied: a new database runs them all, and a rollback runs their `down()`. A migration with such a statement usually needs `transaction = false` now. Adding that field to an applied migration does not trigger the [changed-migration warning](./migrations.md#changed-migrations) ([Migrations run in a transaction](#migrations-run-in-a-transaction)).

5. Search for methods with `@Transactional()` above another decorator, such as `@UseGuards()` or `@Cron()`. The decorator below it takes effect now ([details](#transactional-keeps-the-decorators-below-it)).

## The Prisma schema importer is removed

The `@stingerloom/orm/prisma-import` subpath, the `stingerloom-prisma-import` CLI, the importer's classes and types that the package root re-exported, `OrmErrorCode.PRISMA_PARSE_ERROR` and the optional peer dependency `@mrleebo/prisma-ast` are gone.

To generate entities from a Prisma schema, apply the schema to a database and read it back:

```bash
npx prisma db push
npx stingerloom introspect
```

Entity files the importer already wrote keep working: they import only decorators and types the package still exports.

## Fewer exports from `@stingerloom/orm/mysql`

`IDatabaseType`, `MysqlSchemaInterface` and `AnyEntity` are not MySQL types: they describe the `type` option, the rows every driver's `ISqlDriver.getSchemas()` returns, and the `entities` option. An import of them from `@stingerloom/orm/mysql` fails to compile; import them from the package root:

```typescript
import { AnyEntity, IDatabaseType, MysqlSchemaInterface } from "@stingerloom/orm";
```

`MysqlConnection`, the connector's internal wrapper around a pooled connection, is no longer exported.

## `mysql2` 3.23.1 or later

The `mysql2` peer dependency range is `^3.23.1`; Stingerloom 3.x accepted `^3.0.0`. Older `mysql2` releases have published security advisories, and these are in code the ORM runs on every connection:

- Before 3.9.8: remote code execution and prototype pollution through result parsing.
- Before 3.22.0: the password is sent without TLS when the server, or a machine in between, asks to switch to the `mysql_clear_password` authentication plugin ([GHSA-3f6p-5ww8-9rcr](https://github.com/advisories/GHSA-3f6p-5ww8-9rcr)).

3.23.1 is the first release with no known advisory.

With an older `mysql2` installed, npm refuses the install with `ERESOLVE` and pnpm warns about an unmet peer dependency. Update the driver with the ORM:

```bash
pnpm add @stingerloom/orm@4 mysql2@^3.23.1
```

The command above installs the newest 3.x release. From 3.26 on, mysql2 no longer asks a MySQL 8 server for its RSA public key over a connection without TLS, so a login that needs the key fails. [MySQL 8 logins without TLS](./configuration.md#mysql-8-logins-without-tls) lists the options that fix it.

PostgreSQL and SQLite projects need no change.

## Errors

### Constraint violations are `OrmError`s

A duplicate key fails with `UniqueConstraintViolationError` (`ORM_UNIQUE_VIOLATION`) and a broken foreign key with `ForeignKeyViolationError` (`ORM_FK_VIOLATION`), on every database and from every write path, raw `em.query()` and a deferred constraint checked at COMMIT included. The driver's error is `cause`, so a handler that read the driver's code reads it one level down:

```typescript
// 3.x
if (e.code === "23505" || e.errno === 1062) { /* duplicate */ }

// 4.0
if (e instanceof UniqueConstraintViolationError) { /* duplicate */ }
// or, to keep the driver's code:
if ((e.cause as { code?: string })?.code === "23505") { /* duplicate */ }
```

Both errors also carry `constraint`, `table` and, for a unique key, `columns`, where the database reports them. NOT NULL and CHECK violations still arrive as the driver's errors.

### Connection errors are `OrmError`s

`DatabaseConnectionFailedError` and `NotSupportedDatabaseTypeError` extended `Exception`, so `e instanceof OrmError` was false and they had no `code`. They are `OrmError`s now, with `ORM_CONNECTION_FAILED` / `ORM_UNSUPPORTED_DATABASE`, and `e instanceof Exception` is false for both. A query run before `register()` throws `DatabaseNotConnectedError` (`ORM_NOT_CONNECTED`) instead of a wrapped connection failure.

The errors the driver subpaths throw for a connector or data source that is not connected are `OrmError`s with `ORM_NOT_CONNECTED` too: `PoolNotFound`, `ConnectionNotFound`, `MySqlConnectionError`, `PostgresConnectionError` and `SqliteConnectionError`. Their names, exports and messages are unchanged.

`register()` also opens one connection now. Against a server that is down, a wrong password or a database that does not exist, it throws `ORM_CONNECTION_FAILED` with the driver's error as `cause`, and `retry` retries it. In 3.x it succeeded, and the first query failed instead.

### One code per error concept

| 3.x code | 4.0 code | Thrown for |
| --- | --- | --- |
| `ORM_QUERY_ERROR` | `ORM_INVALID_QUERY` | An `em.query(shape)` result without a declared column, a failed `getRawMany()` coercion, an invalid ORDER BY direction, a write whose rows cannot be read back |
| `ORM_VALIDATION_ERROR` | `ORM_SCHEMA_ERROR` | A `@ComputedColumn` builder the ORM cannot render, an invalid `@FullTextIndex` language, a null byte in an enum value or another DDL literal |
| `ORM_VALIDATION_FAILED` | `ORM_INVALID_CONFIG` | A `replication` option without `master` or `slaves` |

`ORM_VALIDATION_FAILED` now comes only from `ValidationError`. `OrmErrorCode.QUERY_ERROR` and `OrmErrorCode.VALIDATION_ERROR` remain as deprecated aliases with the canonical values, so a comparison against the enum member keeps matching; a comparison against the old string does not.

About sixty places in the expression helpers, the write buffer and other public helpers threw a bare `Error`. Each one now throws an `OrmError` with a code.

### A lost connection in a transaction

| What happened | 3.x | 4.0 |
| --- | --- | --- |
| The server closed the connection while the transaction ran | `ORM_TRANSACTION_ROLLBACK_FAILED` ("Transaction failed and rollback also failed") | `ORM_CONNECTION_LOST`. Nothing was committed; run the transaction again |
| The connection was already gone when COMMIT was due | The driver's error | `ORM_CONNECTION_LOST`, as above |
| The connection was lost after COMMIT was sent, before its reply | The driver's error | `ORM_TRANSACTION_OUTCOME_UNKNOWN`. The server may have committed; check before running the transaction again |

In both new cases the error that failed the transaction is `cause`. A `@Transactional` method whose ROLLBACK fails reports the same codes instead of throwing the ROLLBACK's error. See [Errors](./api-reference.md#errors) and [troubleshooting](./troubleshooting.md#a-transaction-failed-with-orm-transaction-outcome-unknown).

Two other failures no longer report `ORM_TRANSACTION_ROLLBACK_FAILED`:

- A COMMIT that the database refuses fails with the error of the COMMIT, such as `ORM_FK_VIOLATION` for a deferred constraint.
- A transaction that gets no connection from the pool fails with `ORM_CONNECTION_FAILED`.

### An error caught inside a transaction

A transaction that the database had already given up used to look like a success when the callback caught the error. It now fails with `ORM_TRANSACTION_ROLLED_BACK`.

| What the callback caught | 3.x | 4.0 |
| --- | --- | --- |
| Any error of a statement, on PostgreSQL | `em.transaction()` resolved, and nothing was stored | COMMIT fails |
| A deadlock, on MySQL and MariaDB | The statements after it were each committed on their own | The next statement or COMMIT fails |

Look for a `try`/`catch` around a statement inside `em.transaction()` or a `@Transactional` method. To keep the transaction, run that statement with `NESTED` propagation ([Errors Caught Inside a Transaction](./transactions.md#errors-caught-inside-a-transaction)).

## Schema changes the first synchronize applies

### `double` is a floating-point column

`type: "double"` created `DECIMAL(10, 2)` on MySQL / MariaDB and `NUMERIC(10, 2)` on PostgreSQL, so it rounded to two decimal places there and read back as a string, while SQLite stored `REAL`. It is now `DOUBLE` / `DOUBLE PRECISION` / `REAL` everywhere and reads as a `number`.

An existing column declared `double` now differs from the entity. `synchronize: true` converts it, and the conversion counts as a narrowing change, so `failOnDestructiveChange: true` refuses it. To keep an exact column, declare what it already is:

```typescript
@Column({ type: "decimal", precision: 10, scale: 2 })
price!: number;
```

This column reads as a `number` in 4.0. To keep the string 3.x returned on MySQL, MariaDB and PostgreSQL, add `decimalMode: "string"`.

`precision` / `scale` on a `double` column now fail at `register()` and in `migrate:generate` with `ORM_INVALID_CONFIG`.

### `t.decimal()` is a decimal column

`t.decimal(10, 2)` of `defineEntity` created an integer column. `12.34` was stored as `12` on MariaDB and refused on PostgreSQL. It now creates `DECIMAL(10, 2)` / `NUMERIC(10, 2)`, and `synchronize: true` changes an existing column on MySQL, MariaDB and PostgreSQL. The fractions 3.x cut off do not come back; correct those values from their source. SQLite cannot change a column's type: it kept the fraction in 3.x too, and logs a warning until the table is recreated.

### A join column takes the type of the column it references

In 3.x, a relation with `references` / `referencedColumn` to a column other than the primary key, and no `type` in its `@RelationColumn`, got a join column with the type of the primary key, such as an integer for a `VARCHAR(40)` target. It now gets the type of the column it references. `synchronize: true` changes an existing join column that is shorter or of another type. Check its values too: given a related object, `save()` in 3.x stored the primary key of that object instead of the referenced value.

PostgreSQL cannot change `INTEGER` to `UUID`. Drop such a join column before you run `synchronize`, which then adds it as `UUID`. The old values are lost. SQLite logs a warning until the table is recreated.

### The owning side of a `@OneToOne` gets a unique index

The join column of an owning `@OneToOne` was a plain foreign key, so two owners could point at one row, and the inverse side held whichever row was read last. `synchronize` and a generated migration now create `uq_<table>_<column>` on it, and a second owner fails with `ORM_UNIQUE_VIOLATION`. NULL join columns do not count.

`synchronize` adds the index to existing tables too. Where rows already share a related row it cannot: it logs the error under `continueOnError` (the default), or stops the boot without it. Clean the duplicates up first, or declare `unique: false` on the `@OneToOne` to leave the index out:

```typescript
@OneToOne(() => Profile, { unique: false })
```

### More indexes are created

`synchronize` also creates two kinds of index that 3.x left out, on existing tables too:

- An index that a `SINGLE_TABLE` child declares, on the root's table. A unique one cannot be created while rows hold duplicates, so clean them up first. Otherwise `synchronize` logs the error or stops the boot, as for the `@OneToOne` index above.
- A `@JsonIndex` on PostgreSQL. No query of the query builder used a `using: "btree"` index that a 3.x migration created: it holds `profile #>> '{contact,email}'`, and the conditions read `profile -> 'contact' ->> 'email'`. 4.0 writes the index in the second form, but keeps an index that already has the name. Drop the old one in a migration, and create it again there or let `synchronize` do it.

### Changes the server refused in 3.x

3.x logged a warning at each boot for these changes, or did not notice them. With `synchronize: true`, 4.0 carries them out, so read the `"dry-run"` output for them first:

- A PostgreSQL column that holds text gets another type, such as `VARCHAR` to `INTEGER`.
- On MySQL / MariaDB, a key and the foreign keys that reference it change type together, such as `INT` to `BIGINT`.
- The columns of a `@ManyToMany` join table get the type of the keys they reference. SQLite leaves them as they are.
- A column the entity no longer declares is dropped with its values, also when an index uses it. SQLite kept such a column in 3.x, and MariaDB kept one of a unique index over several columns. Copy the values you still need first.

### MySQL / MariaDB `ENUM` value lists are synchronized

The schema diff compared only the type name, so values added to, removed from or reordered in `enumValues` never reached the column. `synchronize: true` now applies the new list with `MODIFY COLUMN`, `"safe"` skips it like other ALTERs, and a removed value counts as a narrowing change for `failOnDestructiveChange`. `migrate:generate` writes the same change.

### A composite key in a `JOINED` hierarchy

A child table's foreign key covers every column of the key, not only the first. On PostgreSQL and MariaDB, earlier versions stored child rows under a wrong key. Repair them before the first boot; see [Composite keys when upgrading](./inheritance-tpt.md#_2-entity-definition).

### A join column that a `JOINED` root and its subclass both declare

This concerns a relation of the root whose join column only a subclass declares as a `@Column`: `owner` on `Animal`, and `@Column({ name: "owner_id" }) ownerId` on `Dog`. Earlier versions created `owner_id` in both tables. `save()` stored `ownerId` in the table of `Dog`, while `find()` read it from the table of `Animal`. Now only the table of `Animal` has the column, and every read and write uses it.

Before the new version saves rows, copy the keys that only the subclass's table holds. The statement runs on all three databases. `dog.owner_id` had no foreign key and may hold the key of an owner that no longer exists; the statement leaves those out:

```sql
UPDATE animal
SET owner_id = (SELECT dog.owner_id FROM dog WHERE dog.id = animal.id)
WHERE owner_id IS NULL
  AND id IN (SELECT id FROM dog WHERE owner_id IN (SELECT id FROM owner));
```

Where both tables hold a key and the two differ, decide which one is right:

```sql
SELECT animal.id, animal.owner_id, dog.owner_id AS dog_owner_id
FROM animal JOIN dog ON dog.id = animal.id
WHERE animal.owner_id <> dog.owner_id;
```

A row with a key in `animal` and NULL in `dog` is not in this list. Either `save()` cleared its `ownerId`, or it was only ever saved through `owner`. The tables do not tell the two apart, and the row keeps the key in `animal`.

Then drop `owner_id` from the table of `Dog`. `synchronize` leaves the column in place in every mode and does not log it. If the column is `NOT NULL` without a default, inserting a `Dog` fails until it is dropped. `migrate:generate` writes the `DROP COLUMN` commented out; uncomment it after you have copied the keys.

If `Dog` also declares a relation of its own on `owner_id`, its table has a foreign key on the column. MySQL and MariaDB refuse to drop the column until that constraint is dropped. SQLite cannot drop the constraint, so the table has to be recreated without it. The new version creates no foreign key on the table of `Dog` for such a relation, and no unique index for a `@OneToOne`.

- `type`, `nullable` and `default` of `ownerId` no longer apply to the column. Set its type and whether it takes NULL in the `@RelationColumn` of `owner`.
- An `@Index()` on `ownerId` is now created on the table of `Animal`.
- `@UniqueIndex` and `@Index([...])` on `Dog` can no longer use `ownerId`. Declare an index on columns of `Animal` alone on `Animal`. An index cannot cover columns of both tables. Until you drop the old column, its unique indexes remain but no longer check new rows.

## Things that now throw

Each of these was previously a silent wrong answer, or a failure far from its cause.

| What you write | 3.x | 4.0 |
| --- | --- | --- |
| `WriteBuffer.flush()` with a `@ManyToOne` / owning `@OneToOne` set to a new instance that is neither persisted in the buffer nor saved. In a buffer with `cascade: false` and `manyToManySync: true`, also such an instance in a `@ManyToMany` collection | Wrote the foreign key as NULL, or left the link out | `InvalidQueryError`, rolled back, queue kept. Persist the related instance and flush again |
| `@RelationColumn({ referencedColumn })` on a `@OneToOne`, naming a column other than the target's primary key | Ignored: every path used the primary key | `ORM_SCHEMA_ERROR` at `register()`. Use a `@ManyToOne` with `referencedColumn` and a `@UniqueIndex` on its join column |
| `references` / `referencedColumn` on a `@ManyToOne` naming no column of the target | Written into the constraint as it was | `ORM_SCHEMA_ERROR` at `register()`. A property name resolves to its column |
| A `@ManyToOne` / owning `@OneToOne` to an entity with a composite primary key, without `referencedColumn` | A foreign key to the first key column, then `foreign key mismatch` on every write | `ORM_SCHEMA_ERROR` at `register()`. List one column per key column in `@RelationColumn([...])` ([Composite Foreign Keys](./relations-composite-keys.md)) |
| Two `@ManyToMany` relations naming one `joinTable.name` with different columns | The second used the first one's table | `ORM_SCHEMA_ERROR` at `register()` naming both |
| `@Entity({ name })` on a child of a `SINGLE_TABLE` root, with a name other than the root's table | Every read and write failed with "no such table" | `ORM_SCHEMA_ERROR` at declaration |
| `createQueryBuilder().where(5)`, `.where(new Date())`, `.where(undefined)`, a string given to `createUpdateBuilder().where()` | Read every row, no row, or updated nothing | `InvalidQueryError` naming the call |
| An unknown name in the conflict columns of `upsert()`, `insertIgnore()`, `batchUpsert()`, `createInsertBuilder().onConflict()` | The driver's unknown-column error, or nothing on MySQL | `InvalidQueryError` with the closest name. Property keys and FK shadow properties map to their columns |
| `SelectQueryBuilder.hint()` with text containing `*/` | Ended the comment, and the rest ran as SQL | `InvalidQueryError` |
| `insertIgnore()`, `createInsertBuilder().doNothing()` or `attachRelation()` on MySQL / MariaDB with a row the server would change or drop (a NULL in a NOT NULL column, a value that is too long, a broken foreign key) | Stored the changed value, or dropped the row and reported `affected: 0` | `ForeignKeyViolationError` for a foreign key; `ORM_INVALID_QUERY` with the server's `errno` and `sqlMessage` on `cause` otherwise. A duplicate key is still skipped |
| `timezone: "local"`, or a zone name such as `"Asia/Seoul"` on MySQL / MariaDB | Warned as an unknown option and ignored | `ORM_INVALID_CONFIG` at `register()`. Leave the option unset, or give an offset such as `"+09:00"` |
| `REQUIRES_NEW` inside a transaction on SQLite | Rolled the outer transaction back and committed the rest of its work statement by statement | `ORM_UNSUPPORTED_OPERATION` before BEGIN; the outer transaction is unchanged |
| With `tenantStrategy: "tenant_column"`, a write whose relation, or `@Column({ name: "tenant_id" })` property, names another tenant | Stored the row for that tenant | `ORM_TENANT_MISMATCH` |
| `register()` of an entity that another EntityManager uses, with a `namingStrategy` that changes its names | Renamed the columns the first EntityManager was querying | `ORM_INVALID_CONFIG`. The first EntityManager keeps working. Give both the same `namingStrategy` |
| A statement of a `Promise.all` in a transaction, issued after another one failed | An error without a code; the statement could also be committed on its own | `ORM_NOT_CONNECTED`; it is not run ([Statements in parallel](./transactions.md#statements-in-parallel)) |
| `replication` with `type: "sqlite"` | Accepted | `ORM_INVALID_CONFIG` at `register()` |

## Things that return different results

### Migrations run in a transaction

On PostgreSQL and SQLite, the statements of `up()` or `down()` and the row in `__migrations` are committed or rolled back together. 3.x sent each statement on its own, so a migration that failed halfway kept its first statements.

Some statements cannot run in a transaction:

- PostgreSQL refuses `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY` and `VACUUM`. It also refuses a statement that uses a value the same migration added with `ALTER TYPE ... ADD VALUE`.
- SQLite ignores `PRAGMA foreign_keys` in a transaction, so the runner refuses it. A migration that sends `VACUUM` or its own `BEGIN` fails too.

A migration with such a statement fails until you set `transaction = false` on it:

```typescript
export class AddEmailIndex extends Migration {
  readonly transaction = false;
  // ...
}
```

MySQL and MariaDB run migrations without a transaction, as before ([Migrations Run in a Transaction](./migrations.md#migrations-run-in-a-transaction)).

The first `migrate:run`, `migrate:rollback` or `migrate:status` also adds a `checksum` column to `__migrations`, so the database user needs the right to alter that table. On SQLite, a run takes a lock in a file beside the database, such as `app.db-stingerloom_migration_lock`. The directory must be writable. The file stays there, so ignore it in version control.

### `migrate:generate` compares more

It now compares the indexes, foreign keys and column defaults of existing tables. The first file after the upgrade can therefore hold statements for differences that were there before: a missing index, a changed `onDelete`, a `DROP INDEX` for an index the entity no longer declares, or a recreated SQLite table. It also holds the column changes of [Schema changes the first synchronize applies](#schema-changes-the-first-synchronize-applies). Read the file before you run it ([What the Schema Diff Does Not Compare](./migrations.md#what-the-schema-diff-does-not-compare)).

### `@Transactional()` keeps the decorators below it

`@Transactional()` dropped what a decorator below it had stored on the method. In 3.x a guard written like this did not run:

```typescript
@Transactional()
@UseGuards(AdminGuard) // ignored in 3.x, applies in 4.0
async remove(id: number) { /* ... */ }
```

The same goes for other decorators that store metadata, such as `@UsePipes()` and `@Cron()`. Check each such method: a guard may now refuse requests, and a job may start to run. A route decorator such as `@Get()` below `@Transactional()` answered 404 in 3.x, and serves requests now.

### A property named like the key of a relation

This concerns an entity with a relation `club` and a separate column property `clubId`. When the join column of `club` is another column, `club_ref`, 3.x mixed the two up:

- Without a `@Column` for `club_ref`, every read put the key of the club into `clubId`, and saving the row wrote it over the value of that column.
- With `@Column({ name: "club_ref" }) clubRef`, saving the row wrote the value of `clubId` into `club_ref`.

The two columns no longer affect each other. A key without a `@Column` is in the property `club_ref` of the row you read, or in the one that `fkProperty` names. Check the values of both columns in existing rows.

A join column declared under its own name is read under that name. With `@Column() club_id` beside `@RelationColumn({ name: "club_id" }) club`, read `club_id`; 3.x filled `clubId` instead.

### A to-one relation a read did not load is left off

A read with `relations` set every other `@ManyToOne` / owning `@OneToOne` of the entities it joined to `null`, which claimed there was no related row. Saving the entity as read then cleared its foreign key: `find(Comment, { relations: ["post"] })`, an edit and a `save()` wrote `author_id = NULL`. Such a relation is now left off the entity (`undefined`), as reads without `relations` already did. A relation the read loaded and found no row for is still `null`, and saving the entity keeps its foreign key as well.

Code that tested an unloaded relation with `=== null` needs `== null`, or should load the relation.

### Transactions on SQLite take turns

SQLite has one connection. Overlapping transactions on it used to interleave, so two concurrent `save()` calls could each report a failure while part of their rows stayed in the table. A transaction the ORM opens now waits until the open one ends, and reads and writes outside it wait the same way. Waiting work fails with `ORM_CONNECTION_FAILED` after `pool.acquireTimeoutMs` (30 seconds by default).

A transaction that awaits work running outside it, such as a promise another request created, holds the connection that work waits for, so both wait until the timeout. Do that work inside the callback or after the transaction ([Transactions on SQLite](./transactions.md#transactions-on-sqlite)).

### A `date` column on SQLite stores the day

In 3.x a `date` column on SQLite stored the instant of the `Date`, so midnight in Seoul became `2026-12-31T15:00:00.000Z`. It now stores the local day, `2027-01-01`, as MySQL and PostgreSQL do, and conditions compare by that day ([`date` columns on SQLite](./timezone.md#date-columns-on-sqlite)). The `from` of a `transformer` on such a column gets this text, and `new Date("2027-01-01")` reads it as midnight UTC.

Rows that 3.x wrote are still read as the same date, but conditions no longer find them, and neither does `save()` when the date is part of the primary key. Convert each `date` column once, foreign keys to a date included. Run the statement in the time zone the application runs in:

```sql
UPDATE events SET day = date(day, 'localtime') WHERE day LIKE '%Z';
```

### Query builder conditions apply the `transformer`

In 3.x `whereNotIn()`, `whereBetween()` and the conditions inside `andWhereGroup()` / `orWhereGroup()` compared a column with the value as you gave it, while `where()` and `whereIn()` applied the `transformer.to` of the column first. Now all of them apply it. Give the value your entity holds, and remove a conversion you wrote for these methods:

```typescript
// price is stored in cents through a transformer
qb.whereBetween("price", 1000, 2000); // 3.x
qb.whereBetween("price", 10, 20); // 4.0
```

A value converted by hand is converted twice, and the query returns other rows without an error. Look at each entity with a `transformer` or a custom column type. Raw `sql` fragments and `qAlias` conditions still take the stored value ([Where the transformer applies](./entities.md#column-transformers)).

### JSON path conditions compare by value

Conditions on a path of a JSON column, such as `u.profile.personal.age.gte(18)`, returned the wrong rows for some values in 3.x, without an error:

| Condition | In 3.x |
|---|---|
| `.gt()` / `.gte()` / `.lt()` / `.lte()` / `.between()` with a number, on PostgreSQL | Compared as text, so `9` was greater than `18`. |
| `.eq(true)` / `.eq(false)`, on MySQL and MariaDB | `true` matched no row, and `false` matched both. |
| `.isNull()` where the document holds a JSON `null`, on MySQL and MariaDB | Did not match. `.as()` read the text `"null"`. |
| `.contains("blue")` on an array, and `.hasKey()` of a key that holds `null`, on SQLite | Did not match. |
| A `Date`, on PostgreSQL and MySQL | Compared in another format than the ISO string JSON stores. |
| `.eq(null)` / `.neq(null)` | Matched no row. They are `.isNull()` and `.isNotNull()` now. |

A workaround such as `.eq("true")` on MySQL or a `sql` fragment with a cast keeps working, and you can remove it. On PostgreSQL an index on the text of the path no longer serves a range of numbers; index the number instead ([How values are compared](./query-builder-json.md#how-values-are-compared)).

### Values and operands in query builder expressions

These expressions of `qAlias()` and `Expressions` gave another result in 3.x:

| Expression | In 3.x |
|---|---|
| A `CASE` of numbers or booleans on PostgreSQL: `iff()`, `mapValues()`, `cases()`, `caseBuilder()`, `buckets()` | Returned text, `"1"` instead of `1`. `.gt()` and `orderBy()` compared it as text, so `10` came before `9`. |
| `.floatValue()` | Rounded to a whole number on MySQL and MariaDB, and kept about six digits on PostgreSQL. |
| A JSON path or an aggregate as an operand, such as `u.email.eq(u.profile.email)` | Was sent as an object: no row matched on PostgreSQL, and other databases failed. |
| `.concat("x")`, `.add(0.5)` on an integer column and `.round(1)` on a `double` column, on PostgreSQL | Failed. |
| `.length()` on SQLite | Failed. |
| `.concat(1)` on SQLite | Appended `1.0`. |

Code that reads the result of a `CASE` as a string on PostgreSQL, as in `row.flag === "1"`, must compare with the number now.

### Date expressions

| Expression | In 3.x |
|---|---|
| `dateDiff()` in days, hours, minutes or seconds on PostgreSQL | Rounded, so 40 hours were 2 days. It counts whole units now, as on the other databases. |
| `dateDiff()` in hours, minutes or seconds on SQLite | Often one too low: 10 minutes could be 9. |
| `dateDiff()` in months or years on SQLite | Approximate: from February 1 to March 1 were 0 months. |
| `.addDays()` and the like on SQLite, in a comparison with a stored date | Had another text form than stored dates, so a comparison on the same day was wrong. The selected text is `2027-01-17T12:00:00.000Z` now, not `2027-01-17 12:00:00`. |
| `.addMonths()` / `.addYears()` on SQLite | January 31 plus one month was March 3. It is February 28 now. |
| `currentTimestamp()` and `currentDate()` on SQLite | The text of `CURRENT_TIMESTAMP`, which is smaller than any stored time of the same day, and the day in UTC. |
| `.addHours(1.5)` and other fractions on MySQL and MariaDB | Rounded to a whole unit. |

A `@ComputedColumn` built from these expressions keeps its old formula in an existing table, because `synchronize` does not compare generated columns. To change it, drop the column and add it again.

### `em.pipe()` skips soft-deleted rows

The raw pipeline read every row, soft-deleted ones included, and rejected `withDeleted`. It now hides rows whose `@DeletedAt` column is set, as `find()` does, in every batch and in `count()`. A pipeline that has to read every row, such as a full export or a purge job, passes the new option:

```typescript
em.pipe(User, { withDeleted: true });
```

An entity without `@DeletedAt` reads the same rows as before ([Soft-Deleted Rows](./raw-pipeline.md#soft-deleted-rows)).

### Pages are ordered by the primary key too

These reads add the primary key to the end of `orderBy`, and order by it when there is none:

- `find()` and `findAndCount()` with `skip`, `take` or a `limit` tuple
- `findWithPage()`
- `paginate()` and `paginatePartial()` of the query builder
- `stream()` and `streamBatch()` of the EntityManager, the repository and the query builder
- `em.pipe()`

In 3.x, rows with equal values could change places between two pages or batches, so some rows were on none and others on two.

- The SQL of these reads changes. Update tests that compare it.
- Rows with equal values come back in the order of the primary key, in the direction of the last `orderBy` column. Name another order in `orderBy` when you need it.
- A `take` without `orderBy` now sorts by the primary key. When any matching rows will do, use `limit` with a single number, which adds nothing.

An index on the ordered column still serves these reads ([Rows With Equal Values](./pagination.md#rows-with-equal-values)).

### Smaller differences

- After `select()` with aggregates or `.as()`, `getMany()` and `getPartialMany()` rows are typed by alias, where 3.x gave `any`. `count()` is `string | number`, and `sum()` and `avg()` can also be `null`, so `rows[0].total.toFixed()` no longer compiles. Convert the value first.
- `cascade` on a `@ManyToMany` did nothing in 3.x. With `"insert"`, `"update"` or `true`, `save()` now saves the rows of the collection and links them. Remove the option if you do not want the collection saved. New rows in it are then reported under the `unknownWriteKeys` policy ([cascade on @ManyToMany](./relations.md#cascade-on-manytomany)).
- Inside a transaction on one connection, an EntityManager on another connection runs its statements on its own database, and they are not rolled back with that transaction. In 3.x they ran on the connection of the open transaction ([Transactions on more than one connection](./transactions.md#transactions-on-more-than-one-connection)).
- `retryOnDeadlock` takes effect only on the call that opens the transaction. Move the option to the outer `em.transaction()`. `@Transactional()` does not take it, so a `@Transactional()` method outside has to become an `em.transaction()` call.
- Saving a row with an unloaded `lazy: true` relation and `cascade` stored an empty row in the related table. It no longer does. Look for such rows that nothing references, and delete them.
- `save()` applies the `transformer` of a key to the join columns that hold it. If you converted the key of a related object by hand, pass the entity's value.
- After an `...AndSelect()` join on a `JOINED` entity, `getRawMany()` and `getPartialMany()` name the columns of the entity with the alias (`d_id` instead of `id`), as for other entities.
- When a subclass declares an inherited column again under another `name`, 3.x wrote two columns. 4.0 writes one: that of the subclass when it only extends a base class, and that of the first declaration in an `@Inheritance` hierarchy. `synchronize: true` drops the other one. In the other modes, drop it yourself or make it nullable ([Declaring an Inherited Column Again](./inheritance-mapping.md#declaring-an-inherited-column-again)).
- The write buffer also writes a `@ManyToMany` changed on its `mappedBy` side, and an array assigned to a collection that was not loaded. The array adds rows and removes none. For a `@OneToMany`, this needs `cascade: ["insert"]` ([Assigning to a collection that was not loaded](./write-buffer.md#assigning-to-a-collection-that-was-not-loaded)).
- A plain string such as `"hello"` is stored in a `json` / `jsonb` column as a JSON string. In 3.x PostgreSQL and MySQL / MariaDB refused it, and SQLite stored the bare text. SQLite rows stored that way are still read, but conditions on the column no longer find them. Convert them once: `UPDATE docs SET body = json_quote(body) WHERE NOT json_valid(body)` ([Automatic stringify / parse](./entities.md#automatic-stringify-parse)).
- `explain()` plans the statement `find()` runs, joins and inheritance included, instead of a statement of its own.
- `batchUpsert()` rows that state different columns are written as `upsert()` writes them, so a column a row leaves out is no longer overwritten with NULL.
- A row of a multi-row INSERT that leaves out a column other rows set gets the column's default, not NULL.
- `save()` with an assigned or composite key updates an existing row and inserts a new one, instead of choosing by how the key is generated.
- `@UniqueIndex`, `@Index` and conflict targets accept a relation's property name and use its join column.
- `insertMany()`, `upsert()` and the other methods that write row objects store the key of the related row when a row holds both the relation and its key property, as `save()` does. In 3.x these methods stored the property ([@RelationColumn Decorator](./relations.md#relationcolumn-decorator)).
- On MySQL / MariaDB, `upsert()`, `batchUpsert()` and `insertIgnore()` log a warning once per entity when another unique key can decide the conflict.
- `save()`, the bulk writes, cascades and the write buffer write an object of an `@Inheritance` subclass as its own class, also where you name the root. The bulk writes refuse an object of a `JOINED` subclass. Rows that 3.x stored as the root class stay so, and saving a subclass object over one does not turn it into a row of the subclass. Correct them in the database first ([Saving a Subclass Through the Root](./inheritance-mapping.md#saving-a-subclass-through-the-root)).
- The write buffer writes the foreign key of a `@ManyToOne` / owning `@OneToOne`, runs the entity's lifecycle hooks on flush, and checks the tenant of both rows before it links a `@ManyToMany` collection.
- The write buffer's `batchUpdate` writes through `saveMany()`, so validation, lifecycle hooks and subscribers run for those rows too, and a stale `@Version` fails the flush.
- `saveMany()` writes a batch of stored rows with batched UPDATE statements. All `beforeUpdate` hooks run before the statement and all `afterUpdate` hooks after it, instead of alternating per row ([Updating existing rows](./entity-manager-writes.md#updating-existing-rows)).
- `register()` closes the connection when it fails after connecting, and later queries on that EntityManager fail with `ORM_NOT_CONNECTED`. 3.x left the connection open, so they still ran ([What counts as a failed attempt](./configuration.md#what-counts-as-a-failed-attempt)).
- The `timezone` connection option is applied. 3.x warned that it was unknown and ignored it, so a configuration that already sets it now changes the session's time zone ([Dates and Timezones](./timezone.md#the-timezone-option)).
- A `type: "mysql"` connection to a MariaDB server logs a warning once per server version. It keeps MySQL's feature set; declare `type: "mariadb"` for MariaDB ([MySQL / MariaDB](./configuration.md#mysql-mariadb)).
- An ESM project (`"type": "module"` with `moduleResolution` `node16`, `nodenext` or `bundler`) is type-checked against declarations built from the ESM output. The declared API is the same. A default import such as `import orm from "@stingerloom/orm"` is now a compile error; under Node it already failed at runtime, because the ESM build has no default export.

The [changelog](https://github.com/biud436/stingerloom-orm/blob/main/CHANGELOG.md) has the full list, with the reason for each change.
