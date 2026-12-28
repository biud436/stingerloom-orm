# EntityManager -- CRUD Basics

**EntityManager** is the central gateway to all database operations in Stingerloom ORM. Every create, read, update, and delete flows through it.

```typescript
import { EntityManager } from "@stingerloom/orm";

const em = new EntityManager();
```

This page covers the essential CRUD lifecycle. For querying features (pagination, aggregates, streaming), see [Querying & Pagination](./entity-manager-querying.md). For batch writes, upserts, and transactions, see [Writes & Transactions](./entity-manager-writes.md).

---

## Connecting -- register()

### Why register() exists

Before any query can run, three things must happen: (1) the ORM needs a live connection to the database, (2) it needs to know what your entity classes look like (which columns, types, and relations exist), and (3) it needs to make sure the database tables actually match those classes. The `register()` method does all three in one call.

Think of it like plugging in an appliance. You cannot toast bread until you plug the toaster into the wall, tell it what kind of bread you have, and verify the heating elements match.

```typescript
import "reflect-metadata";
import { EntityManager } from "@stingerloom/orm";
import { User } from "./user.entity";
import { Post } from "./post.entity";

const em = new EntityManager();

await em.register({
  type: "postgres",          // "mysql" | "postgres" | "sqlite"
  host: "localhost",
  port: 5432,
  username: "postgres",
  password: "password",
  database: "mydb",
  entities: [User, Post],
  synchronize: true,
});
```

### What happens inside register()

`register()` performs three steps internally:

**Step 1 -- Connect.** It creates a connection pool to the database. A pool is a set of reusable connections (like having 10 phone lines instead of 1) so that multiple queries can run concurrently without waiting for each other. The pool size is configurable via the `pool` option.

**Step 2 -- Scan metadata.** It reads the decorators you placed on your entity classes (`@Entity`, `@Column`, `@ManyToOne`, etc.) and builds an internal metadata map. This map tells the ORM: "The `User` class corresponds to the `user` table, it has columns `id`, `name`, `email`, and `id` is the auto-increment primary key." This scanning step is what makes the decorator-based approach work -- you define your schema in TypeScript, and the ORM learns it at startup.

**Step 3 -- Synchronize schema.** If `synchronize` is enabled, the ORM compares the metadata map against the actual database tables and generates DDL to close the gap:

```sql
-- PostgreSQL: if the "user" table doesn't exist yet
CREATE TABLE IF NOT EXISTS "user" (
  "id" SERIAL NOT NULL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL,
  "email" VARCHAR(255) NOT NULL
);

-- MySQL equivalent
CREATE TABLE IF NOT EXISTS `user` (
  `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT,
  `name` VARCHAR(255) NOT NULL,
  `email` VARCHAR(255) NOT NULL
);
```

If a table exists but is missing a column that your entity defines, the ORM adds it:

```sql
-- PostgreSQL
ALTER TABLE "user" ADD "avatar" VARCHAR(255) NULL;

-- MySQL
ALTER TABLE `user` ADD `avatar` VARCHAR(255) NULL;
```

### synchronize modes

| Value | Behavior |
|-------|----------|
| `true` | Full sync -- creates tables, adds **and drops** columns to match entities. |
| `"safe"` | Safe mode -- creates tables and adds columns, but **never alters, drops, or renames**. Skipped changes are summarized in a warning (and listed in full under `logDDL`). |
| `"dry-run"` | Preview -- logs DDL statements that *would* execute, without applying them. |
| `false` (default) | No synchronization. Manage schema with [migrations](./migrations.md). |

::: warning
Use `synchronize: true` only in development. It can drop columns in production. Use [migrations](./migrations.md) for production schema management.
:::

### synchronize options object

The bare forms above couple three independent concerns: resilience, destructive-change safety, and DDL visibility. Pass an object instead to opt into them individually:

```ts
synchronize: {
  mode: "safe",                  // base mode (true | "safe" | "dry-run")
  continueOnError: false,         // abort registerEntities() on first DDL failure
  failOnDestructiveChange: true,  // throw before DROP COLUMN / RENAME COLUMN / narrowing ALTER
  logDDL: true,                   // log every emitted DDL statement
}
```

| Flag | Default | Effect when set |
|------|---------|----------------|
| `mode` | required | Base mode — same semantics as the bare form. |
| `continueOnError` | `true` | When `false`, a failing DDL statement throws `OrmError(SCHEMA_SYNC_FAILED)` and aborts boot instead of being downgraded to a warning. A failure to read the existing tables for the comparison, and an unknown column type, abort boot whatever its value. |
| `failOnDestructiveChange` | `false` | When `true`, DROP COLUMN, RENAME COLUMN, narrowing ALTER (e.g. `varchar(255) → int`, `varchar(255) → varchar(64)`) and removing a value from a MySQL `ENUM` throw `OrmError(SCHEMA_SYNC_DESTRUCTIVE_CHANGE)` before executing. Synchronize never drops tables in any mode. |
| `logDDL` | `false` | When `true`, every emitted DDL statement is logged at info level (CREATE TABLE, ALTER, RENAME, DROP, FULLTEXT INDEX, etc.). Under `"safe"`, the statements the mode skipped are logged too, prefixed with `[skipped: safe mode]`. |

The bare forms (`true`, `"safe"`, `"dry-run"`, `false`) keep working unchanged — they normalize to the same defaults above. A typical production profile is:

```ts
synchronize: {
  mode: "safe",
  continueOnError: false,
  failOnDestructiveChange: true,
}
```

### Named connections (multi-DB)

You can run multiple databases simultaneously by passing a connection name as the second argument:

```typescript
const em = new EntityManager();

// Primary database
await em.register({ type: "postgres", /* ... */ entities: [User] }, "default");

// Analytics database
const analyticsEm = new EntityManager();
await analyticsEm.register({ type: "mysql", /* ... */ entities: [Event] }, "analytics");
```

For the full list of connection options (pooling, retry, replication, query timeout), see the [Configuration Guide](./configuration.md).

---

## Saving -- save()

### Why save() is a "smart upsert"

Most applications have two common write patterns: creating a new record and updating an existing one. Instead of making you call two different methods (like `insert()` and `update()`), `save()` figures out which one to use by looking at the primary key:

- **No PK value present** -- This must be a new record. Run `INSERT`.
- **PK value present** -- This record already exists. Run `UPDATE`.

This is the decision tree inside the ORM:

```
save(User, data)
  |
  +-- data.id is undefined or null?
  |     YES --> INSERT (new row)
  |     NO  --> UPDATE (existing row)
```

That tree is for a key the database generates (`@PrimaryGeneratedColumn()`): a value can only come from a row that exists. When the caller chooses the key, its presence says nothing, so `save()` first checks whether a row with that key exists, in the same transaction, and inserts when there is none:

| Primary key | Key in `data` | What `save()` does |
|---|---|---|
| `@PrimaryGeneratedColumn()` (auto-increment) | absent | `INSERT` |
| | present | `UPDATE`; `EntityNotFoundError` if no row matches |
| `@PrimaryGeneratedColumn("uuid")` | absent | `INSERT` with a generated id |
| | present | `UPDATE` if the row exists, otherwise `INSERT` with the given id |
| `@PrimaryColumn()` (assigned or composite) | every key column present | `UPDATE` if the row exists, otherwise `INSERT` |

The existence check is one extra `SELECT` by primary key. `saveMany()` follows the same rule, with one `SELECT` for a batch whose items all carry their key.

### INSERT example

```typescript
const user = await em.save(User, {
  name: "Alice",
  email: "alice@example.com",
});
console.log(user.id); // 1 -- auto-generated primary key
```

The ORM builds and executes this SQL:

```sql
-- PostgreSQL
INSERT INTO "user" ("name", "email")
VALUES ($1, $2)
RETURNING *
-- Parameters: ['Alice', 'alice@example.com']

-- MySQL
INSERT INTO `user` (`name`, `email`)
VALUES (?, ?)
-- Parameters: ['Alice', 'alice@example.com']
-- Then: SELECT * FROM `user` WHERE `id` = LAST_INSERT_ID()
```

Notice the difference: PostgreSQL supports `RETURNING *`, which gives back the full row (including the generated `id`) in a single round-trip. MySQL does not, so the ORM runs a follow-up `SELECT` by the primary key to fetch the newly created row. When a column `DEFAULT` gives the primary key, such as `DEFAULT (UUID())`, MySQL does not report it. `save()` then returns the values you saved, without the key, and logs a warning. Use `@PrimaryGeneratedColumn("uuid")` to have the ORM generate the key instead.

### UPDATE example

```typescript
const updated = await em.save(User, {
  id: 1,
  name: "Alice Kim",
  email: "alice@example.com",
});
console.log(updated.name); // "Alice Kim"
```

Generated SQL:

```sql
-- PostgreSQL
UPDATE "user"
SET "name" = $1, "email" = $2
WHERE "id" = $3
RETURNING *
-- Parameters: ['Alice Kim', 'alice@example.com', 1]

-- MySQL
UPDATE `user`
SET `name` = ?, `email` = ?
WHERE `id` = ?
-- Parameters: ['Alice Kim', 'alice@example.com', 1]
-- Then: SELECT * FROM `user` WHERE `id` = 1
```

### What happens during save()

1. **Validation** -- If the entity has `@Validation` decorators, they run before the query.
2. **Lifecycle hooks** -- `@BeforeInsert` / `@BeforeUpdate` callbacks fire.
3. **Timestamp injection** -- `@CreateTimestamp` is set on INSERT; `@UpdateTimestamp` is set on INSERT and UPDATE.
4. **Optimistic locking** -- If the entity has a `@Version` column, the ORM checks the version matches and increments it. A mismatch throws `OptimisticLockError`.
5. **Cascade** -- Related entities marked with `cascade: true` are saved recursively.
6. **Event emission** -- `afterInsert` / `afterUpdate` events fire.

### Partial updates

`save()` only touches the columns you provide. Omitted columns are left unchanged:

```typescript
// Only updates the name -- email and other columns are untouched
await em.save(User, { id: 1, name: "Bob" });
```

```sql
-- PostgreSQL
UPDATE "user" SET "name" = $1 WHERE "id" = $2 RETURNING *
-- Parameters: ['Bob', 1]

-- MySQL
UPDATE `user` SET `name` = ? WHERE `id` = ?
-- Parameters: ['Bob', 1]
```

---

## Querying -- find() and findOne()

### Why two methods?

`find()` returns a list. `findOne()` returns exactly one record or `null`. Having both saves you from writing `.filter(...)` or `[0]` boilerplate. More importantly, `findOne()` adds `LIMIT 1` to the SQL, telling the database it can stop scanning as soon as it finds one match -- this is a significant performance optimization on large tables.

### List query -- find()

`find()` always returns `T[]`. An empty table returns `[]`, never `null` or `undefined`.

```typescript
// Fetch all users
const users = await em.find(User);
```

```sql
-- PostgreSQL
SELECT "id", "name", "email" FROM "user"

-- MySQL
SELECT `id`, `name`, `email` FROM `user`
```

#### WHERE condition

```typescript
const activeUsers = await em.find(User, {
  where: { isActive: true },
});
```

```sql
-- PostgreSQL
SELECT "id", "name", "email", "isActive" FROM "user"
WHERE "isActive" = $1
-- Parameters: [true]

-- MySQL
SELECT `id`, `name`, `email`, `isActive` FROM `user`
WHERE `isActive` = ?
-- Parameters: [true]
```

#### ORDER BY + LIMIT

```typescript
const recent = await em.find(Post, {
  orderBy: { createdAt: "DESC" },
  take: 10,
});
```

```sql
-- PostgreSQL
SELECT "id", "title", "createdAt" FROM "post"
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 10

-- MySQL
SELECT `id`, `title`, `createdAt` FROM `post`
ORDER BY `createdAt` DESC, `id` DESC
LIMIT 10
```

#### Multiple WHERE conditions (AND)

Every key in `where` becomes an `AND` condition:

```typescript
const filtered = await em.find(User, {
  where: { isActive: true, role: "admin" },
  orderBy: { name: "ASC" },
});
```

```sql
-- PostgreSQL
SELECT "id", "name", "email", "isActive", "role" FROM "user"
WHERE "isActive" = $1 AND "role" = $2
ORDER BY "name" ASC
-- Parameters: [true, 'admin']

-- MySQL
SELECT `id`, `name`, `email`, `isActive`, `role` FROM `user`
WHERE `isActive` = ? AND `role` = ?
ORDER BY `name` ASC
-- Parameters: [true, 'admin']
```

For more complex queries (OR, subqueries, raw conditions), use the [Query Builder](./query-builder.md).

### Single record -- findOne()

`findOne()` returns `T | null`. Always check for `null` before using the result.

```typescript
const user = await em.findOne(User, { where: { id: 1 } });

if (user === null) {
  throw new Error("User not found");
}

console.log(user.name);
```

```sql
-- PostgreSQL
SELECT "id", "name", "email" FROM "user"
WHERE "id" = $1
LIMIT 1
-- Parameters: [1]

-- MySQL
SELECT `id`, `name`, `email` FROM `user`
WHERE `id` = ?
LIMIT 1
-- Parameters: [1]
```

The `LIMIT 1` is added automatically. On a table with 10 million rows, the database stops at the first match instead of scanning everything.

### Guaranteed result -- findOneOrFail()

When you know a record must exist and want to avoid manual `null` checks, use `findOneOrFail()`. It works exactly like `findOne()` but throws `EntityNotFoundError` if no row is found.

```typescript
// Throws EntityNotFoundError if user does not exist
const user = await em.findOneOrFail(User, { where: { id: 1 } });
console.log(user.name); // Safe -- guaranteed non-null
```

This is useful in service methods where a missing record means invalid input:

```typescript
async getUser(id: number): Promise<User> {
  return em.findOneOrFail(User, { where: { id } });
  // No need for: if (!user) throw new NotFoundException();
}
```

The thrown `EntityNotFoundError` includes the entity name for debugging. The repository equivalent is `userRepo.findOneOrFail({ where: { id } })`.

A `where` whose values are all `undefined` is rejected before the query runs, on `findOne()` and `findOneOrFail()` alike:

```typescript
async getUser(id: number | undefined): Promise<User> {
  return em.findOneOrFail(User, { where: { id } });
  // id undefined -> InvalidQueryError, not an arbitrary user
}
```

Without that check the condition would disappear and the query would read the first row of the table, so "or fail" would never fire. See [undefined values](./entity-manager-querying.md#undefined-values) for the full rule, including the fields that are still skipped when other fields are defined.

### Loading relations

Pass `relations` to eagerly load associated entities via LEFT JOIN:

```typescript
const post = await em.findOne(Post, {
  where: { id: 1 },
  relations: ["author", "tags"],
});

console.log(post.author.name);  // User entity
console.log(post.tags);         // Tag[]
```

For `@ManyToOne` relations like `author`, the ORM generates a LEFT JOIN:

```sql
-- PostgreSQL
SELECT "post"."id", "post"."title", "post"."createdAt", "post"."authorId",
       "author"."id" AS "author__id", "author"."name" AS "author__name"
FROM "post"
LEFT JOIN "user" AS "author" ON "post"."authorId" = "author"."id"
WHERE "post"."id" = $1
LIMIT 1
-- Parameters: [1]
```

For `@ManyToMany` relations like `tags`, the ORM runs a separate query using the join table:

```sql
SELECT "tag".* FROM "tag"
INNER JOIN "post_tags" ON "tag"."id" = "post_tags"."tagId"
WHERE "post_tags"."postId" = $1
-- Parameters: [1]
```

For a deeper look at select, distinct, locking, pagination, and aggregates, see [Querying & Pagination](./entity-manager-querying.md).

### Convenience methods -- findByPK(), findByPKs(), exists(), pluck()

For common lookup patterns, these shortcuts avoid writing `{ where: { id: ... } }` by hand:

```typescript
// Find by primary key
const user = await em.findByPK(User, 1);        // User | null

// Find multiple by primary keys
const users = await em.findByPKs(User, [1, 2, 3]); // User[]

// Same batch load, but returned as a Map for O(1) lookup
const map = await em.findByPKsMap(User, [1, 2, 99]);
map.has(1);   // true  — id 1 was found
map.get(1);   // User instance
map.has(99);  // false — id 99 was not found

// Check if any matching record exists (takes WhereClause directly)
const hasAdmin = await em.exists(User, { role: "admin" }); // boolean
```

`exists()` is more efficient than `find()` + length check because it generates `SELECT 1 ... LIMIT 1` instead of fetching full rows.

These three lookups are strict about `undefined`, because a missing key would widen them instead of narrowing them:

```typescript
await em.findByPK(User, undefined);           // InvalidQueryError
await em.findByPKs(User, [1, undefined]);     // InvalidQueryError
await em.findByPKsMap(User, [1, undefined]);  // InvalidQueryError
await em.exists(User, { role: undefined });   // InvalidQueryError

await em.findByPK(User, null);                // unchanged: reads IS NULL
```

For a composite key, pass every key property — `findByPK(Member, { tenantKey: "t1", userId: undefined })` throws and names `userId` rather than matching any member of `t1`. `null` is still a value there and matches `IS NULL`. Extra non-key properties keep filtering as they did before.

`pluck()` retrieves a flat array of one column's values across matching rows — a concise alternative to `find()` followed by `.map(row => row[column])`:

```typescript
// Flat list of ids for active users
const ids = await em.pluck(User, "id", { active: true });
// -> [1, 2, 3]

// All published post titles — no where clause fetches every row
const titles = await em.pluck(Post, "title");
```

Internally `pluck()` calls `find()` with a single-column `select`, so tenant scoping, soft-delete filtering, and the naming strategy all apply automatically. Row order matches what `find()` returns. The third argument (`where`) is optional; omitting it selects all rows.

On `BaseRepository`, omit the entity class argument:

```typescript
const ids = await userRepo.pluck("id", { active: true });
```

### Constructing entities -- create(), merge(), preload()

These helpers build or prepare entity instances **in memory**. They persist nothing on their own — there is no hidden unit of work or change tracking — so the immediate-execution model is unchanged. When you are ready to write, hand the result to `save()`.

`create()` turns a plain object into a real class instance, identical to one returned by `find()`: instance methods, getters, `@Exclude`, and column transformers all apply. Unlike `save()`, it issues no SQL.

```typescript
const user = em.create(User, { name: "Alice", email });
user.activate();              // instance methods work
await em.save(User, user);    // persist when ready

// Build many at once
const users = em.create(User, [{ name: "A" }, { name: "B" }]);
```

`merge()` layers one or more partial patches onto an existing instance and returns it. Nested plain objects / relations merge recursively; arrays, `Date`s, and `Buffer`s replace as a unit; `undefined` values are skipped so they never null out an existing field (pass an explicit `null` to clear one).

```typescript
em.merge(user, { name: "New name" }, { status: "active" });
```

`preload()` is the read-modify-write shortcut: it loads the row identified by the primary key(s) in the patch, merges the remaining fields onto the loaded instance, and returns it ready for `save()`. Columns you did not mention keep their database values. It returns `undefined` when the patch has no complete primary key or no row matches (mirroring TypeORM), so a partial-update endpoint can distinguish "not found" from "updated".

```typescript
// PATCH /users/1  { name: "New name" }
const patched = await em.preload(User, { id: 1, name: "New name" });
if (!patched) throw new NotFoundException();
await em.save(User, patched); // email, role, ... untouched columns preserved
```

On `BaseRepository`, omit the entity class argument:

```typescript
const draft = userRepo.create({ name: "Alice" });
const patched = await userRepo.preload({ id: 1, name: "New name" });
```

---

## Deleting -- delete()

### Why delete() requires conditions

Permanently removing rows is dangerous. Accidentally deleting all rows in a production table is the kind of mistake that ends careers. That is why `delete()` **requires** a WHERE condition and throws an error if you pass an empty object.

```typescript
const result = await em.delete(User, { id: 1 });
console.log(result.affected); // 1
```

```sql
-- PostgreSQL
DELETE FROM "user" WHERE "id" = $1
-- Parameters: [1]

-- MySQL
DELETE FROM `user` WHERE `id` = ?
-- Parameters: [1]
```

You can delete by any column, not just the primary key:

```typescript
// Delete all inactive users
const result = await em.delete(User, { isActive: false });
console.log(result.affected); // number of deleted rows
```

```sql
-- PostgreSQL
DELETE FROM "user" WHERE "isActive" = $1
-- Parameters: [false]

-- MySQL
DELETE FROM `user` WHERE `isActive` = ?
-- Parameters: [false]
```

::: danger
Calling `delete()` with an empty condition object throws `DeleteWithoutConditionsError`. This is a safety mechanism to prevent accidentally deleting all rows.
:::

```typescript
// This throws DeleteWithoutConditionsError
await em.delete(User, {});
```

---

## Soft Delete -- softDelete() and restore()

### Why soft delete?

Sometimes you want to "delete" data without actually removing it. Think of it like moving a file to the Recycle Bin instead of permanently erasing it. Common reasons:

- **Legal compliance**: Regulations may require you to keep records for a certain period.
- **Undo support**: Users might change their mind. Restoring is trivial with soft delete, impossible with hard delete.
- **Audit trails**: You want to know what existed even after it was "removed."

Soft delete does not remove the row. Instead, it sets a timestamp on the `@DeletedAt` column. Soft-deleted rows are automatically excluded from `find()` and `findOne()`.

### Entity setup

Your entity must have a `@DeletedAt` column:

```typescript
import { Entity, PrimaryGeneratedColumn, Column, DeletedAt } from "@stingerloom/orm";

@Entity()
class Post {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "varchar" })
  title: string;

  @DeletedAt()
  deletedAt: Date | null;
}
```

### Soft deleting

```typescript
await em.softDelete(Post, { id: 1 });
// The row now has deletedAt = '2026-03-22 12:00:00'
```

Under the hood, this is an UPDATE, not a DELETE:

```sql
-- PostgreSQL
UPDATE "post" SET "deletedAt" = NOW() WHERE "id" = $1
-- Parameters: [1]

-- MySQL
UPDATE `post` SET `deletedAt` = NOW() WHERE `id` = ?
-- Parameters: [1]
```

After soft deletion, the row becomes invisible to normal queries because the ORM automatically appends a `WHERE "deletedAt" IS NULL` condition:

```typescript
const posts = await em.find(Post);
// Post with id=1 is NOT included
```

```sql
-- PostgreSQL
SELECT "id", "title", "deletedAt" FROM "post"
WHERE "deletedAt" IS NULL
```

To include soft-deleted rows, pass `withDeleted: true`:

```typescript
const allPosts = await em.find(Post, { withDeleted: true });
// Post with id=1 IS included
```

```sql
-- PostgreSQL (no deletedAt filter)
SELECT "id", "title", "deletedAt" FROM "post"
```

### Restoring

`restore()` sets `deletedAt` back to `NULL`, making the row visible again:

```typescript
await em.restore(Post, { id: 1 });

const post = await em.findOne(Post, { where: { id: 1 } });
// post is now found
```

```sql
-- PostgreSQL
UPDATE "post" SET "deletedAt" = NULL WHERE "id" = $1
-- Parameters: [1]

-- MySQL
UPDATE `post` SET `deletedAt` = NULL WHERE `id` = ?
-- Parameters: [1]
```

---

## Clearing a Table -- clear()

### Why clear() exists (and when to use it)

`clear()` deletes **every row of the entity** that the caller can see. Use it for test teardown or resetting seed data. Never use it in production unless you genuinely want to empty the table.

```typescript
await em.clear(User);
// Every row of the "user" table is deleted
```

```sql
DELETE FROM "user"
```

It is a plain `DELETE`, the same statement on PostgreSQL, MySQL and SQLite, so it behaves like any other write:

- **It runs in the caller's transaction.** Inside `em.transaction()` or `@Transactional()` it commits or rolls back with the rest of the work.
- **It respects the tenant scope.** Under `tenantStrategy: "tenant_column"` it deletes the current tenant's rows only (`DELETE FROM "user" WHERE "tenant_id" = $1`); outside a tenant context the `tenantOnMissingContext` policy applies, as for `delete()`. Under the schema strategies it deletes from the active tenant's table.
- **It writes no other table.** A foreign key that references the deleted rows applies the `onDelete` action you declared: `CASCADE` deletes the referencing rows, `SET NULL` clears their key, and the default (`NO ACTION`) makes `clear()` fail when referencing rows exist, leaving every row in place. Clear the referencing table first:

  ```typescript
  await em.clear(Post); // posts reference users
  await em.clear(User);
  ```

- **It does not restart the identity counter.** The next row inserted gets the next id, not 1.
- **It covers the entity's whole hierarchy.** A `SINGLE_TABLE` child deletes its own subtype's rows (`DELETE FROM "payment" WHERE "payment_type" = 'credit_card'`, see [Single Table Inheritance](./inheritance-sti.md#delete)); a `JOINED` child deletes its rows from its table and the root's, and a `JOINED` root from every table of the hierarchy; a `TABLE_PER_CLASS` root deletes from every concrete table.

Soft-deleted rows are deleted too. No lifecycle hooks, events or `cascade` options run.

::: warning
`clear()` is a permanent, irreversible operation. There is no soft-delete equivalent.
:::

---

## Next Steps

- **[Querying & Pagination](./entity-manager-querying.md)** -- SELECT columns, ordering, DISTINCT, locking, pagination, streaming, aggregates, EXPLAIN
- **[Writes & Transactions](./entity-manager-writes.md)** -- Batch operations, upsert, transactions, raw SQL
- **[Advanced](./entity-manager-advanced.md)** -- Events, subscribers, multi-tenancy, plugins, shutdown, FindOption reference
