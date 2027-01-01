# Write Buffer — Basics

## The Problem with Immediate Saves

With plain `em.save()`, every call immediately hits the database:

```typescript
user.name = "Alice";
await em.save(User, user);     // → UPDATE users SET name='Alice' WHERE id=1
user.email = "alice@new.com";
await em.save(User, user);     // → UPDATE users SET email='alice@new.com' WHERE id=1
```

That's two separate UPDATE queries, two network round-trips, and two transactions — for what could have been a single UPDATE. Now imagine you're processing an order: create a user, create an order, create 5 order items, update inventory for 5 products. That's 12 separate queries.

The **Unit of Work** pattern solves this. Instead of immediately executing each change, you collect all changes in memory, then apply them all at once in a single transaction. Stingerloom's `WriteBuffer` is an opt-in implementation of this pattern.

## Setup

The WriteBuffer is an opt-in plugin. Add it to your EntityManager:

```typescript
import { bufferPlugin } from "@stingerloom/orm";

await em.register({
  // ... connection options
  plugins: [bufferPlugin()],
});

// Create a buffer (your in-memory workspace)
const buf = em.buffer();
```

You can also pass options per-buffer to override the defaults:

```typescript
const buf = em.buffer({ cascade: true, batchInsert: true });
```

For long-lived buffers (e.g., background workers), you can limit the Identity Map size to prevent unbounded memory growth:

```typescript
const buf = em.buffer({ maxIdentityMapSize: 1000 });
// When the map exceeds 1000 entries, the least-recently-used
// clean entities are automatically evicted.
// Dirty, NEW, and REMOVED entities are never evicted.
```

From this point on, all reads and writes go through `buf` instead of `em` directly.

---

## Core Concepts

### Identity Map — "Same row, same object"

Here's a subtle bug that can happen without an Identity Map:

```typescript
// Without Identity Map
const user1 = await em.findOne(User, { where: { id: 1 } });  // { id: 1, name: "Alice" }
const user2 = await em.findOne(User, { where: { id: 1 } });  // { id: 1, name: "Alice" }

user1.name = "Bob";
console.log(user2.name); // Still "Alice" — user2 is a DIFFERENT object!
await em.save(User, user2); // Oops — saves "Alice", overwriting the "Bob" change
```

`user1` and `user2` represent the same database row, but they're different JavaScript objects. Modifying one doesn't affect the other, leading to lost updates.

The Identity Map prevents this. Every entity loaded through the buffer is tracked by its primary key. Loading the same row twice returns **the exact same object reference**:

```typescript
const buf = em.buffer();

const a = await buf.findOne(User, { where: { id: 1 } });
const b = await buf.findOne(User, { where: { id: 1 } });

console.log(a === b); // true — same JavaScript object
```

This also works across `find()` and `findOne()`. If `find()` returns 10 users and one of them (id=1) was already loaded via `findOne()`, the existing tracked instance is reused — not replaced.

A repeated read leaves the values and relations the instance already has, and adds the relations it did not have loaded. A collection that was loaded with `where`, `take` or `skip` holds only some of its rows, so a read of the whole collection completes it. One with an added or removed row that is not flushed yet stays as it is:

```typescript
const post = await buf.findOne(Post, { where: { id: 1 }, relations: { comments: { take: 1 } } });
post.comments.length; // 1

await buf.findOne(Post, { where: { id: 1 }, relations: ["comments"] });
post.comments.length; // every comment of the post
```

Internally, the Identity Map uses a key like `"User:id=1"`. For composite primary keys, it becomes `"Order:userId=1,productId=5"`. Under multi-tenancy, where one primary key names a different row per tenant, the key also names the tenant (`"acme|User:id=1"`). That is the case with `tenant_column`, and with `search_path` / `schema_qualified` on PostgreSQL, so one buffer used under several tenants keeps their rows apart. A shared table (`@NonTenantEntity()` or `@Entity({ schema })`) keeps one key for every tenant. If you attempt to `track()` a different object with the same PK, the buffer throws an `OrmError` with the code `ORM_BUFFER_IDENTITY_CONFLICT` to prevent conflicting state:

```
Identity conflict: another instance of "User" with PK (User:id=1) is already tracked.
Suggestion: Use the existing tracked instance, or untrack() the old one first.
```

The buffer's other methods report misuse the same way: `markDirty()`, `markReadOnly()`, `wrapCollection()` and `refresh()` on an instance the buffer does not track throw `ORM_BUFFER_NOT_TRACKED`, and `remove()` on an instance without a primary key throws `ORM_PRIMARY_KEY_NOT_FOUND`.

#### Memory management

By default, the Identity Map grows without limit — every `findOne()`, `find()`, and `getReference()` call adds entries. For short-lived request-scoped buffers this is fine. For long-lived buffers, set `maxIdentityMapSize` to enable LRU eviction:

```typescript
const buf = em.buffer({ maxIdentityMapSize: 500 });

// After 500+ entries, the least-recently-used clean entities are evicted.
// "Clean" means: snapshot matches current state, not NEW, not REMOVED.
// Dirty entities are NEVER evicted — your pending changes are safe.
```

Evicted entities transition to `EntityState.DETACHED`. You can monitor the current size via `buf.size().identityMap`.

### Dirty Checking — "Only update what changed"

When you load an entity through the buffer, it takes a **snapshot** — a deep clone of all column values at that moment. On `flush()`, it compares the current state against the snapshot and generates an UPDATE that only includes columns that actually changed:

```typescript
const buf = em.buffer();
const user = await buf.findOne(User, { where: { id: 1 } });
// Snapshot taken: { id: 1, name: "Alice", email: "alice@ex.com", age: 25 }

user.name = "Bob";
// Current state:  { id: 1, name: "Bob",   email: "alice@ex.com", age: 25 }
// Diff:           { name: "Bob" }  ← only this column changed

await buf.flush();
```

```sql
UPDATE "user" SET "name" = $1 WHERE "id" = $2
-- parameters: ['Bob', 1]
-- NOTE: email and age are NOT in the SET clause — they didn't change
```

Saving the loaded `user` with `em.save()` instead would send every column the instance holds, changed or not, because `save()` writes the properties it is given.

When the flush writes a row, its snapshot becomes the values it wrote. You can make more changes and flush again:

```typescript
user.email = "bob@new.com";
await buf.flush();
```

```sql
UPDATE "user" SET "email" = $1 WHERE "id" = $2
-- parameters: ['bob@new.com', 1]
-- name is NOT included — it was already "Bob" in the refreshed snapshot
```

The other columns keep what the database holds, even when another connection changed them after you loaded the entity. Use [`@Version`](./entities.md#optimistic-locking-version) to be told about such a change instead.

The diff compares by value: a `Date` by its timestamp, and nested objects, arrays, `Map`, `Set`, `URL` and binary data by what they hold. `null` and `undefined` are different values.

JavaScript does not show the `#private` fields of an object to the buffer. Assign a new object to change one: a change made inside the object is not detected.

#### The primary key stays as it was loaded

The buffer writes an entity to the row it was loaded from. When its primary key no longer names that row, `flush()`, `remove()` and `refresh()` throw an `InvalidQueryError` and write nothing:

```typescript
const tag = await buf.findOne(Tag, { where: { code: "a" } });
tag.code = "b";
await buf.flush(); // InvalidQueryError: The primary key of a tracked "Tag" was changed ...
```

This includes a composite key that a relation is part of: an order line whose key holds the order cannot move to another order. To do something else with the key:

- **Give the row another key**: `buf.updateMany(Tag, { where: { code: "a" }, set: { code: "b" } })`.
- **Store a copy as a new row**: clear a generated key, and call `persist()`. When you choose the key yourself, call `detach()` first, then set the new key and call `persist()`.

### Entity States — The Lifecycle

Every entity instance tracked by the buffer has a lifecycle state:

| State | Meaning | How it gets here | Where it goes |
|-------|---------|------------------|---------------|
| `NEW` | Queued for INSERT, not yet in DB | `persist()` on an object without a generated key, or with a key you chose | → `MANAGED` after flush |
| `MANAGED` | Tracked and synced with DB | Loaded via `find()`/`findOne()`, or flushed | → `DETACHED` or `REMOVED` |
| `DETACHED` | No longer tracked by the buffer | `detach()` or `untrack()` | → `MANAGED` via `merge()`/`track()` |
| `REMOVED` | Marked for DELETE on next flush | `remove()` | → gone after flush, or → `MANAGED` via `persist()` before it |

Here's the full lifecycle in code:

```typescript
const buf = em.buffer();

// 1. NEW — queued for INSERT
const user = new User();
user.name = "Alice";
buf.persist(user);
buf.getState(user);  // EntityState.NEW

// 2. MANAGED — flushed to DB, now tracked
await buf.flush();
buf.getState(user);  // EntityState.MANAGED
console.log(user.id); // auto-generated PK is written back to the object

// 3. Make changes — still MANAGED, but "dirty"
user.name = "Bob";
await buf.flush();
// → UPDATE "user" SET "name" = 'Bob' WHERE "id" = 1

// 4. REMOVED — marked for deletion
buf.remove(user);
buf.getState(user);  // EntityState.REMOVED

// 5. Flushed — DELETE executed, entity is gone
await buf.flush();
// → DELETE FROM "user" WHERE "id" = 1
```

---

## Loading Entities

### findOne / find

These work exactly like `em.findOne()` and `em.find()`, but every returned entity is **automatically tracked** in the buffer — snapshot taken, Identity Map registered:

```typescript
const buf = em.buffer();

const user = await buf.findOne(User, { where: { id: 1 } });
const posts = await buf.find(Post, { where: { authorId: 1 } });

buf.tracked();  // [user, ...posts] — all automatically tracked
```

```sql
SELECT * FROM "user" WHERE "id" = $1
SELECT * FROM "post" WHERE "authorId" = $1
```

You can use all the same `FindOption` properties as regular `em.find()` — `where`, `select`, `orderBy`, `relations`, etc.

### getReference — FK without a query

Sometimes you just need a foreign key reference without loading the full entity. For example, you're creating a Post and need to set `authorId`, but you already know the user's ID:

```typescript
const buf = em.buffer();

// No database query — just creates { id: 5 } and registers in Identity Map
const author = buf.getReference(User, 5);

const post = new Post();
post.title = "Hello";
post.authorId = 5;
buf.persist(post);
await buf.flush();
```

```sql
INSERT INTO "post" ("title", "authorId") VALUES ($1, $2)
-- parameters: ['Hello', 5]
-- No SELECT for user — we just needed the ID
```

If you later call `buf.findOne(User, { where: { id: 5 } })`, it returns the same reference that `getReference()` created — the Identity Map guarantees this. The `findOne()` still hits the database and hydrates the reference in place: untouched columns are filled from the loaded row, while columns you already wrote on the reference stay dirty and win on flush.

Two more behaviors make a reference usable directly, without loading the full entity first:

- **Writes to a reference flush as an UPDATE.** The reference is snapshot-tracked with a PK-only baseline, so exactly the columns you set on it are detected as dirty. Before the UPDATE runs, the flush verifies the row exists with one SELECT — which also hydrates the reference in place — so a write can never silently target a row that is not there:

  ```typescript
  const post = buf.getReference(Post, 10);
  post.title = "Patched";
  await buf.flush();
  // SELECT the post row (existence check + hydration), then
  // UPDATE "post" SET "title" = $1 WHERE "id" = $2
  ```

- **Relation properties work.** They are initialized as lazy proxies. `@OneToMany` / `@ManyToMany` / inverse `@OneToOne` load directly from the reference's PK. `@ManyToOne` and owning-side `@OneToOne` need the FK value the PK-only reference does not carry yet, so their first access hydrates the reference's own row, then loads the target:

  ```typescript
  const post = buf.getReference(Post, 10);
  const author = await post.author; // SELECT the post row (FK), then the author row
  ```

Two contract points to be aware of:

- **A reference to a row that does not exist fails explicitly.** Hydration — whether triggered by a FK-dependent relation access or by the flush-time existence check — throws `EntityNotFoundError` (`ORM_ENTITY_NOT_FOUND`) instead of silently proceeding. A flush aborted this way rolls back the whole transaction, so no other queued work is half-applied.

- **Unloaded scalar columns read as `undefined`.** A reference is PK-only until it is hydrated; reading `ref.title` before hydration returns `undefined` and never triggers a hidden query. To read scalars, hydrate first — `await buf.findOne(Post, { where: { id: 10 } })` fills the same instance in place.

### track — Manually register an entity

If you loaded an entity through `em` (not `buf`) and want the buffer to track it:

```typescript
const user = await em.findOne(User, { where: { id: 1 } });  // loaded outside buffer
buf.track(user);  // now tracked — snapshot taken, Identity Map registered

user.name = "updated";
await buf.flush();
```

```sql
UPDATE "user" SET "name" = $1 WHERE "id" = $2
-- parameters: ['updated', 1]
```

---

## Writing Data

### persist — Instance-based INSERT

`persist()` queues a new entity instance for INSERT. Leave an auto-increment primary key unset (`undefined` or `null`): a value there means a stored row. A key you choose yourself, such as a `@PrimaryColumn()`, may be set. After flush, the database-generated PK is written back to the original object:

```typescript
const buf = em.buffer();

const user = new User();
user.name = "Alice";
user.email = "alice@example.com";
buf.persist(user);
// Nothing has hit the database yet — user is just queued

console.log(user.id);  // undefined — not inserted yet

await buf.flush();

console.log(user.id);  // 42 — auto-generated PK written back!
```

```sql
-- Inside the flush transaction:
INSERT INTO "user" ("name", "email") VALUES ($1, $2) RETURNING "id"
-- parameters: ['Alice', 'alice@example.com']
-- PostgreSQL: RETURNING gives us the generated id
-- MySQL: LAST_INSERT_ID() gives us the generated id
```

If the instance already has an auto-increment PK, `persist()` assumes it's an existing entity and delegates to `track()` for dirty checking instead.

A key the application chooses is different: a `@PrimaryColumn()` key, or a uuid you set yourself on a `@PrimaryGeneratedColumn("uuid")` entity, is present on a brand-new instance too. Unless the buffer already knows the instance, `persist()` queues it, and the flush checks whether a row with that key exists: it inserts the row when there is none, and otherwise updates it, counting an update and firing `preUpdate` / `postUpdate` with every non-key column as the changed data. `preview()` does not read the database, so it lists such an instance as an INSERT.

### save — Plain object INSERT

For quick inserts when you don't need an entity instance:

```typescript
buf.save(User, { name: "Bob", email: "bob@example.com" });
await buf.flush();
```

```sql
INSERT INTO "user" ("name", "email") VALUES ($1, $2)
-- parameters: ['Bob', 'bob@example.com']
```

### remove — Instance-based DELETE

Mark a tracked entity for deletion:

```typescript
const user = await buf.findOne(User, { where: { id: 1 } });
buf.remove(user);
await buf.flush();
```

```sql
DELETE FROM "user" WHERE "id" = $1
-- parameters: [1]
```

If the entity was `persist()`-ed but not yet flushed, `remove()` simply cancels the pending INSERT — no DELETE is needed since the row doesn't exist in the database yet.

It works the other way too: `persist()` on a removed entity before the flush cancels the pending DELETE. The entity is `MANAGED` again, and the changes made to it since it was loaded are written at the next flush.

To replace a row whose key you choose, `remove()` the old instance and `persist()` a new one with the same key. The flush deletes the old row, with the children it cascades to, and then inserts the new one.

A row deleted with `remove()` stays deleted even if a collection or relation of another entity still holds its instance: cascades skip that instance. To store the row again, `persist()` the instance. If the database generates its key, clear the key first; otherwise the buffer takes the row for an existing one and does not insert it. The rows in the instance's own `@ManyToMany` collections are linked again; a link that only another entity's collection still shows does not come back.

### delete — Criteria-based DELETE

Delete by criteria without loading the entity first:

```typescript
buf.delete(User, { id: 1 });
await buf.flush();
```

```sql
DELETE FROM "user" WHERE "id" = $1
-- parameters: [1]
```

---

## Flush — The Moment of Truth

`flush()` is where everything happens. All the changes you've queued up — inserts, updates, deletes — are executed in a **single database transaction**:

```typescript
const result = await buf.flush();
console.log(result);
// { updates: 2, inserts: 1, deletes: 0 }
```

```sql
BEGIN;

-- 1. Updates (dirty tracked entities)
UPDATE "user" SET "name" = $1 WHERE "id" = $2;
UPDATE "user" SET "email" = $3 WHERE "id" = $4;

-- 2. Inserts
INSERT INTO "post" ("title", "authorId") VALUES ($5, $6) RETURNING "id";

-- 3. (Collection diffs, cascade deletes, bulk operations if any)

COMMIT;
```

### Execution order

The flush executes operations in a carefully ordered sequence:

1. **UPDATEs** — dirty tracked entities (parents before children)
   - Then, only when a new row takes the primary key of a removed one: the DELETE of the removed row and of the queued rows that reference it
2. **INSERTs** — persisted instances, then queued saves (parents before children)
3. **Collection diffs** — O2M orphan removal, M2M pivot table sync
4. **Cascade DELETEs** — recursively collected children
5. **DELETEs** — queued removes (children before parents)
6. **Bulk UPDATEs** — `updateMany()` operations
7. **Bulk DELETEs** — `deleteMany()` operations

### Why does order matter?

Consider inserting a Post that references a User via foreign key. If the Post is inserted before the User, the database rejects it — the FK target doesn't exist yet.

The buffer analyzes `@ManyToOne` and `@OneToOne` metadata to build a **dependency graph**, then uses topological sort to ensure:

- **INSERTs:** parents before children (so FK targets exist)
- **DELETEs:** children before parents (so FK constraints aren't violated)

Cycles in the dependency graph are detected and handled gracefully with a fallback to the original order.

### Foreign keys come from the relation

A row's `@ManyToOne` / owning `@OneToOne` key is written from whatever the instance states, with the precedence `save()` uses: the relation set to a related instance contributes that instance's key, a bare value is the key itself, `null` clears it, and the FK property (`authorId`, or the `@Column` on the join column) is used when the relation is not set. A relation that a read gave as `null`, for example because its row is soft-deleted, counts as not set. A relation that was never loaded (still a lazy proxy) leaves the stored key alone.

```typescript
const post = await buf.findOne(Post, { where: { id: 1 } });
post.author = newAuthor;   // a row this buffer persists in the same flush
buf.persist(newAuthor);
await buf.flush();         // INSERT author, then UPDATE post SET author_id = <new id>
```

When the related instance has no key yet, the key is written once the flush has inserted it — also for a self-reference whose target is queued after the row. If the flush never writes that instance, `flush()` throws an `InvalidQueryError` and rolls back, instead of storing the row without its key, even when nothing else changed; `persist()` the related instance or save it first.

### Atomicity — all or nothing

If any operation fails, the entire transaction is rolled back:

```typescript
try {
  await buf.flush();
} catch (error) {
  // ALL operations are rolled back — the database is unchanged
  // The buffer's queues are preserved, so you can fix the issue and retry
  await buf.flush();  // try again
}
```

The tracked entities go back to where they were before the flush too. The keys, `@Version` values and timestamps the flush wrote onto them are undone, and a change the flush had already written to a row is pending again, so the retry writes it. An entity a DELETE in the failed flush took out of the buffer is tracked again.

Inside an `em.transaction()` that you opened, a flush runs in a `SAVEPOINT` of its own. When it fails and you catch the error, only the rows of that flush are undone. The transaction goes on with what it wrote before.

### One buffer under several tenants

A flush writes each change in the tenant it belongs to, whichever tenant `flush()` is called in:

```typescript
const buf = em.buffer();

const invoice = await MetadataContext.run("acme", () => buf.findOne(Invoice, { where: { id: 1 } }));
invoice.paid = true;
await MetadataContext.run("globex", async () => buf.persist(newInvoice));

await buf.flush(); // UPDATE in "acme" and INSERT in "globex", in one transaction
```

- A loaded entity is updated, removed and refreshed in the tenant it was loaded in. What its relations cascade to goes there too.
- `persist()`, `save()`, `delete()`, `updateMany()` and `deleteMany()` run in the tenant they were called in. Under `tenant_column`, `delete()`, `updateMany()` and `deleteMany()` called in `runUnscoped()` reach the rows of every tenant.
- Work queued outside any tenant takes the tenant of the flush. So does a loaded entity of a shared table, whose row is the same for every tenant.

An entity loaded outside any tenant belongs to the default schema under `search_path` and `schema_qualified`, and is written back there. Under `tenant_column`, flush it outside any tenant or in its own: another tenant's flush fails with `ORM_TENANT_MISMATCH`.

### preview — Dry run

Before flushing, inspect what operations will execute without touching the database:

```typescript
const preview = buf.preview();
// [
//   { action: "update", entity: "User", where: { id: 1 }, data: { name: "Bob" } },
//   { action: "insert", entity: "Post", data: { title: "Hello" } },
// ]
```

`preview()` mirrors `flush()`'s rules: entries appear in execution order, read-only entities and (under `DEFERRED_EXPLICIT` change tracking) entities never marked dirty are excluded, and it covers collection changes too — cascade INSERTs of children added to `@OneToMany` arrays, orphan-removal DELETEs (sparing reparented children), `@ManyToMany` pivot-table INSERT/DELETEs, and the cascade-persist children of `persist()`ed instances. It never mutates your entities.

Because `preview()` does not touch the database, four things it cannot know are omitted:

- **Cascade DELETE expansion.** Children of a queued delete are discovered via DB queries at flush time; only the queued delete itself is listed.
- **DB-generated PK values.** FK and pivot values derived from not-yet-generated PKs are missing from the entry data (the operations are still listed). An UPDATE that only writes the key of a related row a cascade inserts first is listed with empty `data`; one that only writes the key of a related row you `persist()` in the same buffer is not listed.
- **Cascade re-saves** of children of dirty tracked parents are not listed.
- **Rows with a key you chose** in a `@ManyToMany` collection. Whether the flush has to insert one takes a query, so only its link is listed.

### size — Queue status

Check how much work is pending:

```typescript
const s = buf.size();
// { tracked: 5, inserts: 1, deletes: 0, persists: 2, bulkUpdates: 0, bulkDeletes: 0, identityMap: 8 }
```

---

## Cascade

When `cascade: true` (the default), the buffer automatically propagates operations through entity relations. This means persisting a parent can automatically insert its children, and removing a parent can automatically delete its children.

### Cascade persist — "Insert the parent and its children together"

If a parent entity has `@OneToMany` children with `cascade: ["insert"]`, persisting the parent also inserts the children:

```typescript
const buf = em.buffer();

const post = new Post();
post.title = "Hello";
post.comments = [
  Object.assign(new Comment(), { body: "First!" }),
  Object.assign(new Comment(), { body: "Nice post" }),
];

buf.persist(post);
await buf.flush();
```

```sql
BEGIN;
-- Parent first (topological order)
INSERT INTO "post" ("title") VALUES ($1) RETURNING "id";
-- parameters: ['Hello']  → returns id = 42

-- Children second (FK automatically set to parent's generated PK)
INSERT INTO "comment" ("body", "postId") VALUES ($2, $3);
-- parameters: ['First!', 42]
INSERT INTO "comment" ("body", "postId") VALUES ($4, $5);
-- parameters: ['Nice post', 42]
COMMIT;
```

Notice that the children's `postId` is automatically set to `42` — the parent's generated PK. You don't need to set it manually.

When a **tracked** parent is flushed dirty, the cascade walks its loaded relations but only writes children that actually changed. An unchanged child is skipped entirely — no UPDATE, no lifecycle events, no `@UpdateTimestamp` bump — and a dirty child is written exactly once, with a single `preUpdate`/`postUpdate` flush-event pair. The flush result counts these cascade UPDATEs under `updates`; cascade INSERTs of new children still count under `inserts`.

### Cascade delete — "Delete the parent and its children together"

If `cascade: ["delete"]` is set, removing a parent also deletes its children:

```typescript
buf.remove(post);
await buf.flush();
```

```sql
BEGIN;
-- Children first (reverse topological order)
DELETE FROM "comment" WHERE "postId" = $1;
-- parameters: [42]

-- Parent last
DELETE FROM "post" WHERE "id" = $1;
-- parameters: [42]
COMMIT;
```

The buffer recursively collects all cascade targets (including grandchildren) before executing deletes in reverse topological order.

### Supported cascade operations by relation type

| Relation | Insert | Update | Delete | Orphan Removal |
|----------|--------|--------|--------|----------------|
| `@OneToMany` | New children auto-inserted | Dirty children auto-updated | Recursive delete | If enabled |
| `@OneToOne` | New related row auto-inserted, from either side | Dirty related row auto-updated, from either side | Related row deleted, from either side | — |
| `@ManyToMany` | New rows auto-inserted, links added, from either side | — | — | Links removed, from either side |

A child that orphan removal deletes, or a row that a removal cascades to, leaves the buffer too. It is no longer tracked, and a PK `findOne` of its row returns `null`.

A child that a cascade inserts is tracked once the flush commits, like an entity you `persist()`, so a later change to it is written at the next flush. A child you move out of a loaded parent into a parent you `persist()` moves with it, and orphan removal does not delete it.

To move a child to another parent, set its own relation or add it to the collection of the other parent. One of the two is enough:

```typescript
const comment = post.comments[0];
comment.post = otherPost;
post.title = "New title";
await buf.flush(); // the comment belongs to otherPost, although post.comments still holds it
```

The flush does not take the child out of the loaded collection it leaves. That collection no longer gives the child its key, so set the relation to move the child back. And with `orphanRemoval`, taking the child out of it does not delete the row. A child whose relation is `null` has no parent, so taking it out does delete it.

On a relation with `cascade: ["insert"]`, you can also `persist()` a child yourself and add it to a parent's collection. The flush inserts it once, with the parent's key in its join column, whichever of the two you queued first. This holds for a loaded parent and for one you `persist()` in the same flush.

```typescript
const post = await buf.findOne(Post, { where: { id: 42 }, relations: ["comments"] });
const comment = Object.assign(new Comment(), { body: "Later" });

buf.persist(comment);
post.comments.push(comment);
await buf.flush(); // INSERT INTO "comment" ("body", "postId") VALUES ('Later', 42)

comment.post === post; // true
```

After the flush, the child's own relation (`comment.post`) refers to the parent. Like an unloaded lazy relation, the property the flush sets is non-enumerable, so `JSON.stringify(post)` does not run into a cycle. Assigning the relation yourself makes it a plain enumerable value.

A `@OneToOne` with `cascade: ["insert"]` is written in the order `save()` uses. On the owning side, the related row is saved before the entity, so its key is part of the entity's own INSERT or UPDATE. On the inverse side, the related row is saved after the entity, with the entity's key in its join column. Assigning a related row to a loaded entity is enough, even when the entity has no other change:

```typescript
const user = await buf.findOne(User, { where: { id: 1 } });

user.profile = Object.assign(new Profile(), { bio: "hi" });     // owning side
user.avatar = Object.assign(new Avatar(), { url: "a.png" });    // inverse side
await buf.flush();
// INSERT INTO "profile" ...
// UPDATE "user" SET "profile_id" = <new id> ...
// INSERT INTO "avatar" ("url", "owner_id") VALUES ('a.png', 1)
```

Assigning `null` or another row to the inverse side leaves the join column of the previous row as it is. To clear it, set the relation on that row's own side: `avatar.owner = null`. The join column has a unique index by default, so assigning another row without clearing the previous one fails the flush with `ORM_UNIQUE_VIOLATION`.

A `@ManyToMany` is written from either side, whether or not the relation sets `cascade`. The flush inserts each new row in the collection, cascades that row's own relations, and then writes the links (the join-table rows). A row that already exists is linked, and the cascade does not update it; a change to a tracked row is written as usual. A bare key is linked too. Adding a row to the collection of a loaded entity is enough, even when the entity has no other change:

```typescript
const post = await buf.findOne(Post, { where: { id: 42 }, relations: ["tags"] });

post.tags.push(Object.assign(new Tag(), { label: "new" }), buf.getReference(Tag, 7));
await buf.flush();
// INSERT INTO "tag" ("label") VALUES ('new')
// INSERT INTO "post_tags" ("post_id", "tag_id") VALUES (42, <new id>)
// INSERT INTO "post_tags" ("post_id", "tag_id") VALUES (42, 7)
```

Changing one side is enough: `tag.posts.push(post)` writes the same link as `post.tags.push(tag)`, and a link that both sides state is written once. The flush does not update a collection already loaded on the other side. If you take a post out of `tag.posts`, its link is removed even though a loaded `post.tags` still shows the tag.

Links are compared by key, so replacing a row with another instance of the same row changes nothing. When `persist()` updates a row that already exists, because you chose its key, the flush adds the links that are missing and removes none, as `save()` does.

With `cascade: false` and `manyToManySync: true`, the flush writes the links of a `@ManyToMany` collection but does not insert its new rows for you: `persist()` them, or save them first. Otherwise `flush()` fails and rolls back. It throws an `InvalidQueryError` when the row has no key yet, and a `ForeignKeyViolationError` from the join table when you chose its key.

### Assigning to a collection that was not loaded

When you assign an array to a `@OneToMany` or `@ManyToMany` that was never loaded, the flush adds its rows to the relation, as `save()` does. The buffer has no record of the rows the relation already holds, so it keeps them, even with `orphanRemoval`. A `@OneToMany` needs `cascade: ["insert"]`; without it, the flush ignores the array.

```typescript
// Post 42 is linked to tag 1.
const post = await buf.findOne(Post, { where: { id: 42 } });

post.tags = [buf.getReference(Tag, 7)];
await buf.flush(); // adds the link to tag 7 and keeps the link to tag 1
```

To replace or empty a collection, load it first, with `relations` or `await post.tags`, and then assign the array. The flush compares it with the rows that were loaded. For a `@OneToMany`, children missing from the array are deleted only with `orphanRemoval`; without it they stay as they are.

```typescript
const post = await buf.findOne(Post, { where: { id: 42 }, relations: ["tags"] });

post.tags = [buf.getReference(Tag, 7)];
await buf.flush(); // adds the link to tag 7 and removes the link to tag 1
```

### Cascade merge / detach / refresh

These operations also propagate through the relation graph when cascade is enabled:

```typescript
buf.merge(detachedPost);   // merges post + its tracked children
buf.detach(post);          // detaches post + its tracked children
await buf.refresh(post);   // reloads post + its tracked children from DB
```

---

## State Management

### untrack / detach

Both remove an entity from the buffer, but with a key difference:

```typescript
buf.untrack(user);   // remove from tracking — NO cascade to related entities
buf.detach(user);    // remove from tracking — CASCADE to related entities
```

Use `untrack()` when you want to stop tracking one specific entity. Use `detach()` when you want to stop tracking an entity and everything connected to it.

### detachByPk / detachAll

Variants for when you don't hold the instance reference, or want to detach everything at once.

```typescript
// Detach by PK — handy when you only have an ID from an external request
buf.detachByPk(User, 7);
buf.detachByPk(OrderItem, { orderId: 1, productId: 42 }); // composite PK

// Detach every tracked entity in one call
buf.detachAll();
```

`detachByPk()` looks up the instance in the Identity Map and delegates to `detach()`. If nothing matches, it is a no-op.

`detachAll()` clears every tracked entity plus the pending `persist` queue, transitioning each instance to `DETACHED`. Class/criteria-based queues (`delete`, `bulkUpdate`, `bulkDelete`, `save`) are left untouched — call `clear()` to wipe queues as well.

### merge

Re-attach a detached entity. If a tracked instance with the same PK exists, the detached values are copied into the existing tracked instance:

```typescript
// user was detached earlier, then modified outside the buffer
const detachedUser = { id: 1, name: "Updated Name" };
buf.merge(detachedUser);
// If User#1 is already tracked, its name is updated to "Updated Name"
// If not, the detached instance is tracked fresh
```

A `@ManyToOne` or owning `@OneToOne` relation is copied as well when the detached instance has it, or has its key property such as `authorId`. `null` clears the relation. What the detached instance does not have stays as it is in the tracked one, and so do collections.

### refresh

Reload an entity from the database, updating all fields in-place:

```typescript
await buf.refresh(user);
// Re-queries the DB for user's PK
// Updates all fields on the existing object
// Takes a new snapshot for dirty checking
```

```sql
SELECT * FROM "user" WHERE "id" = $1
-- parameters: [1]
```

Relations follow the row too. A loaded `@ManyToOne` or owning `@OneToOne` relation is loaded again when its foreign key is no longer the same, with one query each. A loaded collection is not queried again: it goes back to the rows it was loaded with, or that the last flush wrote.

This is useful when you suspect another process has modified the row and you want the latest data. If the row is gone (another process deleted it), `refresh()` throws `EntityNotFoundError` (`ORM_ENTITY_NOT_FOUND`).

### clear

Nuclear option — remove all tracked entities, clear the Identity Map, and discard all queued operations:

```typescript
buf.clear();
// Identity Map: empty
// Tracked entities: none
// Queued inserts/deletes: none
```

---

## Next Steps

- [Write Buffer — Advanced](./write-buffer-advanced.md) — Lazy loading, locking, batch DML, flush modes, nested UoW
- [Plugin System](./plugins.md) — Writing custom plugins
- [Transactions](./transactions.md) — Manual and decorator-based transactions
- [API Reference](./api-reference.md) — Full method signatures
