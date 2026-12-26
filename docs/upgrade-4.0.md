# Upgrading to 4.0

4.0 reports failures as typed `OrmError`s instead of the driver's own errors, refuses relation declarations the schema cannot build, and closes paths that lost data in `save()` round trips and the write buffer. It also removes the Prisma schema importer. Most applications upgrade by changing the version number, then checking two places: error handlers that read driver error codes, and the first `synchronize` against an existing database.

MySQL and MariaDB projects also need `mysql2` 3.23.1 or later ([details](#mysql2-3-23-1-or-later)).

```bash
pnpm add @stingerloom/orm@4
```

## Start here

Three checks find nearly everything this page describes.

1. Run the type checker and your test suite, with logging enabled. A declaration that 4.0 refuses fails `register()` with the reason, and the rest shows up as an exception or a warning.

   ```bash
   npx tsc --noEmit
   ```

2. Search your error handling for driver error codes and the codes 4.0 merged: `"23505"`, `"23503"`, `1062`, `1452`, `"ER_DUP_ENTRY"`, `"SQLITE_CONSTRAINT`, `"ORM_QUERY_ERROR"`, `"ORM_VALIDATION_ERROR"`, `instanceof Exception`. [Errors](#errors) says what each one becomes.

3. Before the first boot with `synchronize` against an existing database, see what it would change:

   ```typescript
   await em.register({ /* ... */, synchronize: "dry-run" });
   ```

   It logs the DDL without running it. Expect changes for `double` columns, the join column of each owning `@OneToOne`, and MySQL / MariaDB `ENUM` value lists ([Schema changes](#schema-changes-the-first-synchronize-applies)).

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

`precision` / `scale` on a `double` column now fail at `register()` and in `migrate:generate` with `ORM_INVALID_CONFIG`.

### The owning side of a `@OneToOne` gets a unique index

The join column of an owning `@OneToOne` was a plain foreign key, so two owners could point at one row, and the inverse side held whichever row was read last. `synchronize` and a generated migration now create `uq_<table>_<column>` on it, and a second owner fails with `ORM_UNIQUE_VIOLATION`. NULL join columns do not count.

`synchronize` adds the index to existing tables too. Where rows already share a related row it cannot: it logs the error under `continueOnError` (the default), or stops the boot without it. Clean the duplicates up first, or declare `unique: false` on the `@OneToOne` to leave the index out:

```typescript
@OneToOne(() => Profile, { unique: false })
```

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
| `WriteBuffer.flush()` with a `@ManyToOne` / owning `@OneToOne` set to a new instance that is neither persisted in the buffer nor saved | Wrote the foreign key as NULL | `InvalidQueryError`, rolled back, queue kept. Persist the related instance and flush again |
| `@RelationColumn({ referencedColumn })` on a `@OneToOne`, naming a column other than the target's primary key | Ignored: every path used the primary key | `ORM_SCHEMA_ERROR` at `register()`. Use a `@ManyToOne` with `referencedColumn` and a `@UniqueIndex` on its join column |
| `references` / `referencedColumn` on a `@ManyToOne` naming no column of the target | Written into the constraint as it was | `ORM_SCHEMA_ERROR` at `register()`. A property name resolves to its column |
| A `@ManyToOne` / owning `@OneToOne` to an entity with a composite primary key, without `referencedColumn` | A foreign key to the first key column, then `foreign key mismatch` on every write | `ORM_SCHEMA_ERROR` at `register()` |
| Two `@ManyToMany` relations naming one `joinTable.name` with different columns | The second used the first one's table | `ORM_SCHEMA_ERROR` at `register()` naming both |
| `@Entity({ name })` on a child of a `SINGLE_TABLE` root, with a name other than the root's table | Every read and write failed with "no such table" | `ORM_SCHEMA_ERROR` at declaration |
| `createQueryBuilder().where(5)`, `.where(new Date())`, `.where(undefined)`, a string given to `createUpdateBuilder().where()` | Read every row, no row, or updated nothing | `InvalidQueryError` naming the call |
| An unknown name in the conflict columns of `upsert()`, `insertIgnore()`, `batchUpsert()`, `createInsertBuilder().onConflict()` | The driver's unknown-column error, or nothing on MySQL | `InvalidQueryError` with the closest name. Property keys and FK shadow properties map to their columns |
| `SelectQueryBuilder.hint()` with text containing `*/` | Ended the comment, and the rest ran as SQL | `InvalidQueryError` |
| `insertIgnore()`, `createInsertBuilder().doNothing()` or `attachRelation()` on MySQL / MariaDB with a row the server would change or drop (a NULL in a NOT NULL column, a value that is too long, a broken foreign key) | Stored the changed value, or dropped the row and reported `affected: 0` | `ForeignKeyViolationError` for a foreign key; `ORM_INVALID_QUERY` with the server's `errno` and `sqlMessage` on `cause` otherwise. A duplicate key is still skipped |
| `timezone: "local"`, or a zone name such as `"Asia/Seoul"` on MySQL / MariaDB | Warned as an unknown option and ignored | `INVALID_CONFIG` at `register()`. Leave the option unset, or give an offset such as `"+09:00"` |
| `REQUIRES_NEW` inside a transaction on SQLite | Rolled the outer transaction back and committed the rest of its work statement by statement | `ORM_UNSUPPORTED_OPERATION` before BEGIN; the outer transaction is unchanged |

## Things that return different results

### A to-one relation a read did not load is left off

A read with `relations` set every other `@ManyToOne` / owning `@OneToOne` of the entities it joined to `null`, which claimed there was no related row. Saving the entity as read then cleared its foreign key: `find(Comment, { relations: ["post"] })`, an edit and a `save()` wrote `author_id = NULL`. Such a relation is now left off the entity (`undefined`), as reads without `relations` already did. A relation the read loaded and found no row for is still `null`.

Code that tested an unloaded relation with `=== null` needs `== null`, or should load the relation.

### Transactions on SQLite take turns

SQLite has one connection. Overlapping transactions on it used to interleave, so two concurrent `save()` calls could each report a failure while part of their rows stayed in the table. A transaction the ORM opens now waits until the open one ends, and reads and writes outside it wait the same way. Waiting work fails with `ORM_CONNECTION_FAILED` after `pool.acquireTimeoutMs` (30 seconds by default).

A transaction that awaits work running outside it, such as a promise another request created, holds the connection that work waits for, so both wait until the timeout. Do that work inside the callback or after the transaction ([Transactions on SQLite](./transactions.md#transactions-on-sqlite)).

### `em.pipe()` skips soft-deleted rows

The raw pipeline read every row, soft-deleted ones included, and rejected `withDeleted`. It now hides rows whose `@DeletedAt` column is set, as `find()` does, in every batch and in `count()`. A pipeline that has to read every row, such as a full export or a purge job, passes the new option:

```typescript
em.pipe(User, { withDeleted: true });
```

An entity without `@DeletedAt` reads the same rows as before ([Soft-Deleted Rows](./raw-pipeline.md#soft-deleted-rows)).

### Pages are ordered by the primary key too

`find()` and `findAndCount()` with `skip`, `take` or a `limit` tuple, `findWithPage()` and the query builder's `paginate()` add the primary key to the end of `orderBy`, and order by it when there is none. In 3.x, rows with equal values could change places between two pages, so some rows were on no page and others on two.

- The SQL of these reads changes. Update tests that compare it.
- Rows with equal values come back in the order of the primary key, in the direction of the last `orderBy` column. Name another order in `orderBy` when you need it.
- A `take` without `orderBy` now sorts by the primary key. When any matching rows will do, use `limit` with a single number, which adds nothing.

An index on the ordered column still serves these reads ([Rows With Equal Values](./pagination.md#rows-with-equal-values)).

### Smaller differences

- `explain()` plans the statement `find()` runs, joins and inheritance included, instead of a statement of its own.
- `batchUpsert()` rows that state different columns are written as `upsert()` writes them, so a column a row leaves out is no longer overwritten with NULL.
- A row of a multi-row INSERT that leaves out a column other rows set gets the column's default, not NULL.
- `save()` with an assigned or composite key updates an existing row and inserts a new one, instead of choosing by how the key is generated.
- `@UniqueIndex`, `@Index` and conflict targets accept a relation's property name and use its join column.
- `insertMany()`, `upsert()` and the other methods that write row objects store the key of the related row when a row holds both the relation and its key property, as `save()` does. In 3.x these methods stored the property ([@RelationColumn Decorator](./relations.md#relationcolumn-decorator)).
- On MySQL / MariaDB, `upsert()`, `batchUpsert()` and `insertIgnore()` log a warning once per entity when another unique key can decide the conflict.
- `save()`, the bulk writes, cascades and the write buffer write an object of an `@Inheritance` subclass as its own class, also where you name the root. The bulk writes refuse an object of a `JOINED` subclass ([Saving a Subclass Through the Root](./inheritance-mapping.md#saving-a-subclass-through-the-root)).
- The write buffer writes the foreign key of a `@ManyToOne` / owning `@OneToOne`, runs the entity's lifecycle hooks on flush, and checks the tenant of both rows before it links a `@ManyToMany` collection.
- The write buffer's `batchUpdate` writes through `saveMany()`, so validation, lifecycle hooks and subscribers run for those rows too, and a stale `@Version` fails the flush.
- `saveMany()` writes a batch of stored rows with batched UPDATE statements. All `beforeUpdate` hooks run before the statement and all `afterUpdate` hooks after it, instead of alternating per row ([Updating existing rows](./entity-manager-writes.md#updating-existing-rows)).
- `register()` closes the connection when it fails after connecting, and later queries on that EntityManager fail with `ORM_NOT_CONNECTED`. 3.x left the connection open, so they still ran ([What counts as a failed attempt](./configuration.md#what-counts-as-a-failed-attempt)).
- The `timezone` connection option is applied. 3.x warned that it was unknown and ignored it, so a configuration that already sets it now changes the session's time zone ([Dates and Timezones](./timezone.md#the-timezone-option)).
- A `type: "mysql"` connection to a MariaDB server logs a warning once per server version. It keeps MySQL's feature set; declare `type: "mariadb"` for MariaDB ([MySQL / MariaDB](./configuration.md#mysql-mariadb)).
- An ESM project (`"type": "module"` with `moduleResolution` `node16`, `nodenext` or `bundler`) is type-checked against declarations built from the ESM output. The declared API is the same. A default import such as `import orm from "@stingerloom/orm"` is now a compile error; under Node it already failed at runtime, because the ESM build has no default export.

The [changelog](https://github.com/biud436/stingerloom-orm/blob/main/CHANGELOG.md) has the full list, with the reason for each change.
