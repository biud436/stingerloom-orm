# Relations

A **Relation** is a connection between two entities. It reflects real-world relationships in the database, such as "a blog post has an author" or "an owner has multiple cats."

But before diving into decorators, let's understand the problem relations solve.

Without relations, you would store an owner's ID as a plain integer in the cat table, then manually write JOIN queries to fetch the owner's data when loading a cat. You would also need to handle foreign key constraints, null checks, and data integrity yourself. Relations automate all of this: you declare the connection once, and the ORM generates the correct JOINs, FK constraints, and DDL for you.

Stingerloom ORM supports four types of relations.

| Relation | Example | Decorator |
|----------|---------|-----------|
| Many-to-One (N:1) | Cat -> Owner | `@ManyToOne` |
| One-to-Many (1:N) | Owner -> Cats | `@OneToMany` |
| One-to-One (1:1) | User -> Profile | `@OneToOne` |
| Many-to-Many (N:M) | Post <-> Tag | `@ManyToMany` |

Let's start with the most common Many-to-One relation and work through each one.

## @ManyToOne -- "Who is this cat's owner?"

### Why This Relation Exists

Think about the relationship between cats and owners. One owner can have multiple cats, but each cat has only one owner. If you store all data in a single table, you would duplicate the owner's information for every cat:

| cat_name | owner_name | owner_email |
|----------|-----------|-------------|
| Whiskers | John | john@mail.com |
| Cheddar | John | john@mail.com |
| Luna | Jane | jane@mail.com |

This is wasteful and dangerous -- if John changes his email, you need to update multiple rows, and if you miss one, your data is inconsistent. The solution is **normalization**: store owners in one table and cats in another, then link them with a **foreign key** (FK).

A foreign key is a column in one table that references the primary key of another table. It is a promise: "this value always points to a valid row in the other table."

### How It Works

First, create the two entities.

```typescript
// owner.entity.ts
import { Entity, PrimaryGeneratedColumn, Column } from "@stingerloom/orm";

@Entity()
export class Owner {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;
}
```

```typescript
// cat.entity.ts
import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, RelationColumn } from "@stingerloom/orm";
import { Owner } from "./owner.entity";

@Entity()
export class Cat {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;

  @ManyToOne(() => Owner, (owner) => owner.cats)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}
```

### The Generated DDL

Here is the exact SQL that Stingerloom generates for these two entities.

**PostgreSQL:**

```sql
CREATE TABLE "owner" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL
);

CREATE TABLE "cat" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL,
  "owner_id" INTEGER
);

ALTER TABLE "cat"
  ADD CONSTRAINT "fk_cat_owner_id_a1b2c3d4"
  FOREIGN KEY ("owner_id") REFERENCES "owner" ("id")
  ON DELETE NO ACTION ON UPDATE NO ACTION;
```

**MySQL:**

```sql
CREATE TABLE `owner` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`id`)
);

CREATE TABLE `cat` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(255) NOT NULL,
  `owner_id` INT,
  PRIMARY KEY (`id`)
);

ALTER TABLE `cat`
  ADD CONSTRAINT `fk_cat_owner_id_a1b2c3d4`
  FOREIGN KEY (`owner_id`) REFERENCES `owner` (`id`)
  ON DELETE NO ACTION ON UPDATE NO ACTION;
```

Notice three things:

1. The `owner_id` column is created on the `cat` table (the "many" side always holds the FK)
2. The `ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY` ensures every `owner_id` value corresponds to an existing `owner.id`
3. The FK constraint name includes a hash suffix (like `a1b2c3d4`) for uniqueness

### The Generated SELECT with JOIN

When you load a cat with its owner, Stingerloom generates a LEFT JOIN query:

```typescript
const cat = await em.findOne(Cat, {
  where: { id: 1 },
  relations: ["owner"],
});
```

**Generated SQL (PostgreSQL):**

```sql
SELECT
  "cat"."id",
  "cat"."name",
  "cat"."owner_id",
  "owner"."id"   AS "owner__id",
  "owner"."name" AS "owner__name"
FROM "cat"
LEFT JOIN "owner" AS "owner" ON "cat"."owner_id" = "owner"."id"
WHERE "cat"."id" = 1;
```

A `LEFT JOIN` means "return the cat even if it has no owner (owner_id is NULL)." If you used an `INNER JOIN` instead, cats without owners would be excluded from results.

### Understanding the Decorator Arguments

Looking at the arguments of `@ManyToOne`:

- `() => Owner` -- The target entity (wrapped in a function to prevent circular references at import time)
- `(owner) => owner.cats` -- The inverse property. This argument is required; for a unidirectional relation (no inverse property on the target), pass `() => undefined`.
- An optional third argument carries options such as `eager`, `cascade`, `onDelete` (see below)

The FK column itself is declared by `@RelationColumn({ name: "owner_id" })` on the same property. You can also omit `@RelationColumn` entirely -- see **@Column-based FK Auto-Detection** below.

### @Column-based FK Auto-Detection

Naming the FK column on every relation is repetitive and risks mismatch with `@Column`'s DB column name. Stingerloom automatically uses the **actual DB name** of the `@Column` as the FK column when a `@Column` with the `{propertyName}Id` pattern is declared on the same entity.

```typescript
@Entity()
export class Cat {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;

  // FK column with DB column name "owner_fk"
  @Column({ name: "owner_fk", type: "int" })
  ownerId!: number;

  // "owner_fk" from ownerId's DB name is auto-applied — no explicit FK declaration
  @ManyToOne(() => Owner, (owner) => owner.cats)
  owner!: Owner;
}
```

The resolution priority is as follows.

1. If `@RelationColumn` is attached to the property -> use its `name` (or infer `{propertyName}Id` if omitted)
2. If `@ManyToOne`'s `joinColumn` option is specified -> use as-is (legacy -- deprecated on the decorator API, see below)
3. If a `@Column` with `{propertyName}Id` is declared on the same entity -> use that `@Column`'s DB column name
4. If none of the above -> the FK column **cannot be resolved**. A `@ManyToOne` is always the owning side, so this means the FK is **not persisted** on insert/update and the relation cannot be loaded. A warning is logged; add `@RelationColumn({ name: "..." })` (or a `{propertyName}Id` `@Column`) to fix it.

Declaring a `@Column` also has the advantage of being able to directly read and write FK values on the entity.

```typescript
const cat = new Cat();
cat.ownerId = 3;          // Set FK value directly (no need to load the Owner)
await em.save(Cat, cat);

console.log(cat.ownerId); // Read FK value directly
```

This generates:

```sql
INSERT INTO "cat" ("name", "owner_fk") VALUES ('Whiskers', 3);
```

### @RelationColumn Decorator

`@RelationColumn` provides a declarative way to define FK columns on `@ManyToOne` and `@OneToOne` properties. It generates the FK column in DDL automatically, without requiring a separate `@Column` declaration.

```typescript
import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, RelationColumn } from "@stingerloom/orm";

@Entity()
export class Post {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  title!: string;

  @ManyToOne(() => User, (user) => user.posts)
  @RelationColumn({ name: "author_id" })
  author!: User;
}
```

This is equivalent to manually declaring `@Column({ type: "int", name: "author_id", nullable: true }) authorId!: number` plus setting `joinColumn: "author_id"` on `@ManyToOne`.

**Auto-inference:** If you omit `name`, it defaults to `{propertyName}Id` and logs a warning.

```typescript
@ManyToOne(() => User, (user) => user.posts)
@RelationColumn()        // inferred as "authorId", warn logged
author!: User;
```

**Options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | `{propertyName}Id` | FK column name in the database |
| `type` | `ColumnType` | type of the referenced column | FK column type (e.g., `"int"`, `"bigint"`, `"uuid"`) |
| `nullable` | `boolean` | `true` | Whether the FK column allows NULL |
| `referencedColumn` | `string` | target PK | The column to reference in the target entity (`@ManyToOne` only) |

**Coexisting with @Column:** If you also need direct FK access (e.g., `post.authorId = 5`), declare both `@Column` and `@RelationColumn` with the same name. The DDL will not create a duplicate column. Reads put the foreign key into the property of that `@Column`, whatever its name, and not into `{propertyName}Id` as well.

```typescript
@Column({ type: "int", name: "author_id", nullable: true })
authorId!: number | null;   // Direct FK access: post.authorId = 5

@ManyToOne(() => User, (user) => user.posts)
@RelationColumn({ name: "author_id" })
author?: User | null;
```

When a row holds both, every write that takes a row stores the key of the related row: `save()`, `upsert()`, `insertMany()` and the others. A post that was read with its `author` keeps that author when you change only `post.authorId`. To change it through `authorId`, read the post without the relation, or set `post.author = undefined`. To clear the key, set both `post.author` and `post.authorId` to `null`.

A read gives a relation as `null` when it finds no related row, for example because the author is soft-deleted. That `null` counts as not given: saving the post keeps its author, or stores the `post.authorId` you changed. This holds for the object the read returned. In a copy such as `{ ...post }`, `save()` takes the `null` as given and clears the key, so leave the relation out of it.

### Legacy: the joinColumn Option

Before `@RelationColumn` existed, the FK column name was passed as a decorator option:

```typescript
// Legacy form — works, but logs a deprecation warning
@ManyToOne(() => Owner, (owner) => owner.cats, { joinColumn: "owner_id" })
owner!: Owner;
```

This still works — it is the second tier of the FK resolution order above — but it is **deprecated on the decorator API** (`@ManyToOne` / `@OneToOne`) and logs a warning at startup. Migrate by moving the name into `@RelationColumn`:

```typescript
@ManyToOne(() => Owner, (owner) => owner.cats)
@RelationColumn({ name: "owner_id" })
owner!: Owner;
```

> **Note** This deprecation applies to the decorator API only. The `joinColumn` key in the code-first APIs — `t.manyToOne(() => Owner, { joinColumn: "owner_id" })` in `defineEntity()`, and the `relations` block of an `EntitySchema` — is a different, fully supported contract with no deprecation.

### Custom FK Property Names (fkProperty)

Stingerloom's `qAlias()` and other property→column resolvers follow the convention that a relation `workspace` has a sibling FK property named `workspaceId`. When you need a custom FK property name (e.g. when porting from another ORM), pass `fkProperty` on the relation decorator so the resolvers map it to the underlying join column.

```typescript
@Entity()
export class Member {
  @PrimaryGeneratedColumn()
  id!: number;

  // Custom FK property name — does not follow the {relProp}Id convention.
  @ManyToOne(() => Workspace, (w) => w.members, { fkProperty: "wsId" })
  @RelationColumn({ name: "workspace_id" })
  workspace!: Workspace;

  wsId?: number; // bare backing property — no @Column needed
}

// qAlias(Member).wsId.eq(...) now resolves to "workspace_id"
const m = qAlias(Member, "m");
qb.where(m.wsId.eq(42));
```

Without `fkProperty`, `qAlias(Member).wsId.eq(42)` would render as `m.wsId` in SQL and the database would reject the unknown column. The convention path (`workspaceId`) is unaffected and continues to work alongside the explicit override.

`fkProperty` is also available on `@OneToOne`. When both the convention name (`{relProp}Id`) and an explicit `fkProperty` are present, both map to the same join column. To use the convention name for a column that is not the foreign key, set `fkProperty` or declare the join column as a `@Column`. With neither, the property still holds its own column, and reads put the foreign key under the name of the join column. In the example above, without `fkProperty` and with `workspaceId` mapped to another column, that is `workspace_id`. When the property of another column already has that name, the key goes under `{relProp}_{joinColumn}`.

### Referencing Non-PK Columns (references)

By default, FKs reference the target entity's PK. To reference a column other than the PK, use `@RelationColumn`'s `referencedColumn` option.

```typescript
@ManyToOne(() => Owner, (owner) => owner.cats)
@RelationColumn({
  name: "owner_uuid_fk",
  type: "uuid",
  referencedColumn: "uuid",  // References Owner.uuid column instead of Owner.id
})
owner!: Owner;
```

(`@ManyToOne`'s `references` option expresses the same thing and remains the form used by the code-first `defineEntity()` / `EntitySchema` APIs; when both are present, `referencedColumn` wins.)

`referencedColumn` / `references` may name the column or its property: for a property `isoCode` that a naming strategy stores as `iso_code`, either name works. A name that is neither is rejected at `register()` with a `SCHEMA_ERROR`.

The join column then holds the value of that column everywhere, not only in the constraint: `save()` writes `owner.uuid` when given an `Owner` instance (a bare value is taken as the `uuid` itself), `relations: ["owner"]` and lazy loading find the owner by `uuid`, and the inverse `@OneToMany` (`owner.cats`, `withCount`, cascades) matches cats by it. The referenced column should be unique -- the databases require that for the constraint, and a to-one relation resolves to a single row. A cascading save of the `@OneToMany` side needs the parent's referenced value in the object being saved.

Without a `type`, the join column takes the type and length of the referenced column. With `type: "varchar"`, it still takes the length from there. An `enum` or `array` column is the exception: declare its join column with `@Column` as well, with the same type options. For an `enum` on PostgreSQL, set the same `enumName` on both.

`referencedColumn` applies to `@ManyToOne`. A `@OneToOne` always references the target's primary key, so `register()` rejects a `@OneToOne` whose `referencedColumn` names any other column with a `SCHEMA_ERROR`; earlier versions ignored the option on every path. For a one-to-one link through another column, declare a `@ManyToOne` with `referencedColumn` and add a `@UniqueIndex` over its join column.

> **Composite primary keys** A foreign key column references one column. When the target entity has a composite primary key (`@PrimaryColumn()` on more than one property), a `@ManyToOne` or an owning `@OneToOne` lists one column for each key column; see [Composite Foreign Keys](./relations-composite-keys.md). When `synchronize` builds the schema, a relation that keeps one column must instead name a unique column of the target with `referencedColumn` (`@ManyToOne` only) or set `createForeignKeyConstraints: false`, and a `@ManyToMany` cannot use that entity on either side. `register()` rejects such a relation with a `SCHEMA_ERROR` that names the relation and the key columns, and `migrate:generate` rejects it the same way before it writes a migration.

This generates:

```sql
ALTER TABLE "cat"
  ADD CONSTRAINT "fk_cat_owner_uuid_fk_e5f6g7h8"
  FOREIGN KEY ("owner_uuid_fk") REFERENCES "owner" ("uuid");
```

### Referential Actions (onDelete / onUpdate)

By default, foreign keys use `ON DELETE NO ACTION ON UPDATE NO ACTION`. This means the database will reject any attempt to delete an owner who still has cats, or to change an owner's PK. You can change this behavior using `onDelete` and `onUpdate` options.

```typescript
@ManyToOne(() => Owner, (owner) => owner.cats, {
  onDelete: "CASCADE",     // Delete cats when owner is deleted
  onUpdate: "CASCADE",     // Update FK when owner PK changes
})
@RelationColumn({ name: "owner_id" })
owner!: Owner;
```

This generates:

```sql
ALTER TABLE "cat"
  ADD CONSTRAINT "fk_cat_owner_id_a1b2c3d4"
  FOREIGN KEY ("owner_id") REFERENCES "owner" ("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
```

With `CASCADE`, if you delete owner #3, the database automatically deletes all cats where `owner_id = 3`. Without it, the delete would fail with a foreign key violation error.

Available actions:

| Action | Behavior |
|--------|----------|
| `'NO ACTION'` | Reject if child rows exist (default) |
| `'RESTRICT'` | Same as NO ACTION (checked immediately) |
| `'CASCADE'` | Delete/update children automatically |
| `'SET NULL'` | Set FK to NULL (column must be nullable) |
| `'SET DEFAULT'` | Set FK to its default value |

These options work on both `@ManyToOne` and `@OneToOne`. Any other value throws when `synchronize` starts, before any DDL runs -- the action is written into the statement as given.

The actions are part of the constraint, so they take effect when the constraint is created: when `synchronize` or a generated migration creates the table or adds the relation. When a relation whose constraint already exists changes `onDelete` / `onUpdate`, `synchronize` leaves the constraint as it is. On PostgreSQL and MySQL / MariaDB, `migrate:generate` writes a migration that drops the constraint and adds it again with the new actions; on SQLite, one that recreates the table -- see [What the Schema Diff Does Not Compare](./migrations.md#what-the-schema-diff-does-not-compare). Written by hand, the migration looks like this:

```sql
-- PostgreSQL (MySQL: DROP FOREIGN KEY `fk_cat_owner_id_a1b2c3d4`)
ALTER TABLE "cat" DROP CONSTRAINT "fk_cat_owner_id_a1b2c3d4";
ALTER TABLE "cat" ADD CONSTRAINT "fk_cat_owner_id_a1b2c3d4"
  FOREIGN KEY ("owner_id") REFERENCES "owner" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

> **Before 3.0**, `synchronize` on PostgreSQL and MySQL / MariaDB created every relation constraint with `ON DELETE NO ACTION ON UPDATE NO ACTION`, whatever the relation declared (SQLite and `migrate:generate` were not affected). A constraint created that way stays so after upgrading. On PostgreSQL and MySQL / MariaDB, `migrate:generate` writes a migration that recreates it; to fix it by hand, check `information_schema.referential_constraints` and recreate it as above.

### Skipping FK Constraints (createForeignKeyConstraints)

In some cases (e.g., cross-database references, performance-critical tables), you may want to skip FK constraint creation while keeping the logical relation.

```typescript
@ManyToOne(() => ExternalEntity, (e) => e.items, {
  createForeignKeyConstraints: false,  // No FK constraint in DDL
})
@RelationColumn({ name: "external_id" })
external!: ExternalEntity;
```

The column is still created, but no `ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY` is generated. The ORM still understands the relation and generates JOINs correctly -- it just does not ask the database to enforce the link. This option also works on `@OneToOne`.

### SQLite and FK Constraints

SQLite cannot `ALTER TABLE ... ADD FOREIGN KEY`, so on SQLite schema sync embeds FK constraints directly into the `CREATE TABLE` statement instead (including join tables for `@ManyToMany` and the child-to-root FK for TPT inheritance). Two consequences:

- FK constraints are only created **together with the table**. If you add a relation to an entity whose table already exists, `synchronize` adds the join column but no database-level constraint. `migrate:generate` writes a migration that recreates the table with the constraint (see [Recreating a SQLite Table](./migrations.md#recreating-a-sqlite-table)).
- SQLite enforces FK constraints only on a connection that ran `PRAGMA foreign_keys = ON`. The ORM runs it on every connection it opens; another client of the same file has to run it too.

### Mutual References Under ESM (`Relation<T>`)

Two decorator entities that reference each other — `Post.author` pointing at `User`, `User.posts` pointing back — form a circular import. The decorator's `() => User` thunk handles that fine, but `emitDecoratorMetadata` also emits an *eager* `design:type` reference to the class for every single-valued relation property. Under CommonJS a circular require just yields `undefined` there; under **ESM**, module bindings are live and reading one before its module finishes evaluating throws:

```
ReferenceError: Cannot access 'User' before initialization
```

The fix is the `Relation<T>` wrapper type exported from `@stingerloom/orm`:

```typescript
import { Entity, ManyToOne, type Relation } from "@stingerloom/orm";
import { User } from "./user.entity.js";

@Entity()
export class Post {
  @ManyToOne(() => User, (user) => user.posts)
  author!: Relation<User>;
}
```

`Relation<User>` is just `User` to the type checker, but because the outer reference resolves to a type alias with no runtime value, `design:type` serializes as `Object` instead of the entity class — no eager reference, no crash. The ORM never reads `design:type` for relation properties (the thunk is the source of truth), so nothing is lost.

Only single-valued relations (`@ManyToOne`, `@OneToOne`) need the wrapper; collection properties (`Post[]`) already serialize as `Array`. The introspection generator emits `Relation<T>` automatically. CJS-only projects work without it, but the wrapper is harmless there — use it whenever entities reference each other and the code may run as ESM.

## @OneToMany -- "What are this owner's cats?"

### Why This Is the Inverse Side

If you want to fetch a list of cats from the owner side, add `@OneToMany`. This is the inverse direction of `@ManyToOne`.

A critical thing to understand: **`@OneToMany` does NOT create any column in the database.** The foreign key column (`owner_id`) lives on the `cat` table, created by `@ManyToOne`. The `@OneToMany` decorator simply tells the ORM "when someone asks for an owner's cats, look up the `cat` table using the FK."

Think of it this way: in the real world, each cat wears a collar with its owner's name (that is the FK). The owner does not carry a list of cat IDs. To find an owner's cats, you look at all the collars.

### How It Works

```typescript
// owner.entity.ts
import { Entity, PrimaryGeneratedColumn, Column, OneToMany } from "@stingerloom/orm";
import { Cat } from "./cat.entity";

@Entity()
export class Owner {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;

  @OneToMany(() => Cat, { mappedBy: "owner" })
  cats!: Cat[];
}
```

`mappedBy: "owner"` means "the `owner` property on the Cat entity holds the foreign key." This tells the ORM which column to use in the JOIN.

**The Owner table DDL does NOT change.** No extra column is added:

```sql
-- PostgreSQL
CREATE TABLE "owner" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL
);
-- That's it. No "cats" column exists.
```

> **Hint** `mappedBy` supports **IntelliSense auto-completion** for the target entity's property names. When you type `mappedBy: ""` in your IDE, Cat entity's property list will be displayed. The same applies to `@ManyToMany`'s `mappedBy` and `@OneToOne`'s `inverseSide`.

`register()` checks the name before any table is created: a `mappedBy` that matches no `@ManyToOne` on the target (`"ownr"`) fails with `Did you mean "owner"?` instead of a `no such column` error on the first load. The same check covers a `@OneToOne` `inverseSide`, a `@ManyToMany` with no join table on either side, and a relation target missing from `entities` — see [Invalid relation mapping](./troubleshooting.md#invalid-relation-mapping-at-register).

### The Generated SELECT

Now you can fetch an owner's cats.

```typescript
const owner = await em.findOne(Owner, {
  where: { id: 1 },
  relations: ["cats"],
});

console.log(owner.cats); // [{ id: 1, name: "Whiskers" }, { id: 2, name: "Cheddar" }]
```

**Generated SQL (PostgreSQL):**

```sql
-- Step 1: Load the owner
SELECT * FROM "owner" WHERE "id" = 1;

-- Step 2: Load the related cats using the FK
SELECT * FROM "cat" WHERE "owner_id" = 1;
```

The ORM runs two separate queries: one for the owner, one for the cats. It then stitches them together into a single object with a `cats` array.

> **Hint** Without specifying `relations`, `cats` will not be loaded. Explicitly load only when needed, so you do not pay for queries you do not use.

## Eager Loading and Lazy Loading

### Why Loading Strategies Matter

Consider a page that lists 50 cats. If each cat has an owner, and you load owners one-by-one as you iterate:

```sql
SELECT * FROM "cat";                          -- 1 query: get 50 cats
SELECT * FROM "owner" WHERE "id" = 1;         -- query #2
SELECT * FROM "owner" WHERE "id" = 2;         -- query #3
...
SELECT * FROM "owner" WHERE "id" = 50;        -- query #51
```

That is 51 queries total. This is called the **N+1 problem**: 1 query to get N cats, then N queries to get each owner. On a fast database it might take 50ms, but on a network-separated database it could take 5 seconds.

The solution is to load the related data in fewer queries, either upfront (eager) or on-demand (lazy).

If writing `relations: ["owner"]` every time is tedious, there are two automatic loading methods.

### Eager Loading -- Always Fetch Together (1 query with JOIN)

Setting `eager: true` automatically executes a LEFT JOIN when `find()` or `findOne()` is called.

```typescript
// cat.entity.ts
@ManyToOne(() => Owner, (owner) => owner.cats, {
  eager: true,  // owner is automatically loaded on find()
})
@RelationColumn({ name: "owner_id" })
owner!: Owner;
```

```typescript
const cat = await em.findOne(Cat, { where: { id: 1 } });
console.log(cat.owner.name); // "John" — loaded without relations option
```

`findWithCursor()` attaches the same eager relations, loaded with one batched query per relation per page (the keyset statement itself never JOINs). Eager loading reads one level deep on every path: the eager relations of the root entity are attached, but entities reached through `relations` (a cat's owner's cats, say) do not have *their* eager relations resolved — name them with a [nested relation](#nested-relations) when you need them. A soft-deleted target hydrates as `null` unless the read passes `withDeleted`.

**Generated SQL (PostgreSQL):**

```sql
SELECT
  "cat"."id",
  "cat"."name",
  "cat"."owner_id",
  "owner"."id"   AS "owner__id",
  "owner"."name" AS "owner__name"
FROM "cat"
LEFT JOIN "owner" AS "owner" ON "cat"."owner_id" = "owner"."id"
WHERE "cat"."id" = 1;
```

This is a single query that returns all the data in one round-trip. The LEFT JOIN means "include the cat even if it has no owner." Useful when related data is always needed.

### Lazy Loading -- Fetch on Access (separate query)

Setting `lazy: true` uses Proxy-based deferred loading. A DB query is executed at the moment the property is actually accessed.

```typescript
// cat.entity.ts
@ManyToOne(() => Owner, (owner) => owner.cats, {
  lazy: true,  // Query executes on access
})
@RelationColumn({ name: "owner_id" })
owner!: Owner;
```

```typescript
const cat = await em.findOne(Cat, { where: { id: 1 } });
// At this point, only the cat row is loaded. No JOIN, no extra query.

const owner = await cat.owner; // SELECT executes NOW
console.log(owner.name);
```

**Generated SQL (PostgreSQL):**

```sql
-- On findOne(Cat):
SELECT * FROM "cat" WHERE "id" = 1;

-- On accessing cat.owner (triggered by the Proxy):
SELECT * FROM "owner" WHERE "id" = 3;
```

Lazy loading is useful when the relation is rarely accessed. If you list 50 cats and only display the owner for the first one, you avoid 49 unnecessary queries.

Under [multi-tenancy](./multi-tenancy.md), the query runs in the tenant the row was read in, also when the property is accessed in another one.

Naming a lazy relation in `relations` loads it with the read like any other relation, so `cat.owner` holds the owner itself (`await cat.owner` keeps working) and its [nested relations](#nested-relations) can be loaded with it.

> **Hint** An unloaded lazy property is non-enumerable, so `JSON.stringify(cat)`, spread, and `Object.keys` skip it without firing a query. Once loaded (or assigned), it becomes a plain enumerable value and serializes normally — serialization always reflects exactly what has been loaded. A failed lazy load rejects callers that `await` it, but a discarded synchronous access never crashes the process with an unhandled rejection.

### The N+1 Trade-off

| Strategy | Queries for 50 cats with owners | Best for |
|----------|-------------------------------|----------|
| No loading | 1 (no owners) | When you don't need the relation |
| `relations: ["owner"]` | 1 (JOIN) | Explicit per-query control |
| `eager: true` | 1 (JOIN) | When the relation is always needed |
| `lazy: true` | 1 to 51 (depends on access) | When the relation is rarely needed |

> **Warning** `eager` and `lazy` cannot be used simultaneously. If both are set, `eager` takes priority.

> **Hint** Stingerloom includes a **QueryTracker** that detects N+1 patterns at runtime and logs a warning. See the [EntityManager](./entity-manager.md) documentation for details on enabling it.

## @OneToOne -- "A user's profile"

### Why One-to-One Exists

One user, one profile. You could put all profile fields directly on the User table, but there are reasons to separate them:

1. The profile is large (bio, avatar URL, social links) and rarely loaded
2. Different access patterns: the user table is read on every request, the profile only on the profile page
3. Separation of concerns: user authentication data vs. display data

A One-to-One relation stores a foreign key on one side, the owner side. The foreign key column also gets a unique index, so no two owners point at the same related row ([One owner per related row](#one-owner-per-related-row)).

### Unidirectional (Owner Side Only)

```typescript
// profile.entity.ts
@Entity()
export class Profile {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "text" })
  bio!: string;
}
```

```typescript
// user.entity.ts
import { Entity, PrimaryGeneratedColumn, Column, OneToOne, RelationColumn } from "@stingerloom/orm";
import { Profile } from "./profile.entity";

@Entity()
export class User {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;

  @OneToOne(() => Profile, { eager: true })
  @RelationColumn({ name: "profile_id" })
  profile!: Profile;
}
```

### The Generated DDL

**PostgreSQL:**

```sql
CREATE TABLE "profile" (
  "id" SERIAL PRIMARY KEY,
  "bio" TEXT NOT NULL
);

CREATE TABLE "user" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL,
  "profile_id" INTEGER
);

CREATE UNIQUE INDEX "uq_user_profile_id" ON "user" ("profile_id");

ALTER TABLE "user"
  ADD CONSTRAINT "fk_user_profile_id_c3d4e5f6"
  FOREIGN KEY ("profile_id") REFERENCES "profile" ("id")
  ON DELETE NO ACTION ON UPDATE NO ACTION;
```

A `profile_id` column with a unique index is created in the user table. Since `eager: true`, the Profile is loaded together when querying User.

**Generated SQL for eager loading (PostgreSQL):**

```sql
SELECT
  "user"."id",
  "user"."name",
  "user"."profile_id",
  "profile"."id"  AS "profile__id",
  "profile"."bio" AS "profile__bio"
FROM "user"
LEFT JOIN "profile" AS "profile" ON "user"."profile_id" = "profile"."id"
WHERE "user"."id" = 1;
```

> **Hint** `@OneToOne` resolves its FK column exactly like `@ManyToOne`: `@RelationColumn` first, then the legacy `joinColumn` option, then a `{propertyName}Id` `@Column` (e.g. `@Column({ name: "profile_fk" }) profileId: number`).

### One Owner per Related Row

The unique index on the join column is what keeps the relation one-to-one in the database. Saving a second user with the same profile fails with `ORM_UNIQUE_VIOLATION`. A NULL join column does not count, so any number of users can have no profile. A join column that is already unique by itself, such as the primary key or a single-column `@UniqueIndex`, gets no second index.

`synchronize` adds the index to a table that already exists as well. If rows there already share a related row, the index cannot be created: `synchronize` logs the error and goes on, or stops the boot under `continueOnError: false`. Remove the duplicates, or keep the table as it is with `unique: false`:

```typescript
@OneToOne(() => Profile, { unique: false })
@RelationColumn({ name: "profile_id" })
profile!: Profile;
```

Without the index nothing stops two owners from sharing a row. The inverse side (`profile.user`, below) then holds the last of them read, and the ORM logs a warning once per relation.

A generated migration creates the index too, both with a new table and on a table that already exists. Versions through 3.0.0 created no index for a `@OneToOne`.

### Saving the Owner Side

The owner side's key is written like a `@ManyToOne`'s: pass the related instance, its bare key, or the `${property}Id` shadow property.

```typescript
const profile = await em.save(Profile, { bio: "Hello" });

const user = await em.save(User, { name: "Alice", profile }); // profile_id = profile.id
await em.save(User, { id: user.id, profile: otherProfile });  // reassign
await em.save(User, { id: user.id, profile: null });          // clear the key
```

`save()`, `saveMany()`, `insertMany()`, `insertManyAndReturn()` and the upsert family all write it, and a payload that leaves the relation out keeps the stored key. A related instance must already have its primary key. The inverse side (`Profile.user` below) holds no column, so set the relation on the owner. Before 3.0 no write method stored the owner's key and the column stayed `NULL`; only `updateMany()` with the shadow property wrote it.

### Bidirectional

If you also want to reference User from Profile, use `inverseSide`.

```typescript
// user.entity.ts — Owner side (the side with the FK)
@OneToOne(() => Profile, { inverseSide: "user" })
@RelationColumn({ name: "profile_id" })
profile!: Profile;

// profile.entity.ts — Inverse side
@OneToOne(() => User, { inverseSide: "profile" })
user!: User;
```

Like `@OneToMany`, the inverse side does NOT create any additional column. The `profile_id` FK lives on the `user` table only.

```typescript
// Query from the inverse side
const profile = await em.findOne(Profile, {
  where: { id: 1 },
  relations: ["user"],
});
console.log(profile.user.name); // "John"
```

**Generated SQL (PostgreSQL):**

```sql
SELECT "id", "bio" FROM "profile" WHERE "id" = $1 LIMIT $2;

SELECT "id", "name", "profile_id" AS "__stg_o2o_fk"
FROM "user"
WHERE "profile_id" IN ($1);
```

The inverse side holds no key to JOIN on, so it is loaded by a second query that looks for the user rows whose `profile_id` matches — one query for all the profiles a read returns, not one per profile.

## @ManyToMany -- "Tagging Posts"

### Why Many-to-Many Requires a Join Table

Blog posts can have tags, and a single tag can be used on multiple posts. This is a **Many-to-Many (N:M)** relation.

You cannot represent this with a single FK column. If you add a `tag_id` to the post table, each post can only have one tag. If you add a `post_id` to the tag table, each tag can only be on one post. Neither works.

The solution is a **join table** (also called a "junction table" or "bridge table"): a third table with two FK columns, one pointing to each side.

```
post (id, title)
  |
  +--- post_tags (post_id, tag_id) --- join table
  |
tag (id, name)
```

Each row in `post_tags` represents one connection: "post #1 has tag #2."

### How It Works

```typescript
// post.entity.ts — Owner side
import { Entity, PrimaryGeneratedColumn, Column, ManyToMany } from "@stingerloom/orm";
import { Tag } from "./tag.entity";

@Entity()
export class Post {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  title!: string;

  @ManyToMany(() => Tag, {
    joinTable: {
      name: "post_tags",           // Join table name
      joinColumn: "post_id",       // FK for the current entity
      inverseJoinColumn: "tag_id", // FK for the target entity
    },
  })
  tags!: Tag[];
}
```

```typescript
// tag.entity.ts — Inverse side
import { Entity, PrimaryGeneratedColumn, Column, ManyToMany } from "@stingerloom/orm";
import { Post } from "./post.entity";

@Entity()
export class Tag {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  name!: string;

  @ManyToMany(() => Post, { mappedBy: "tags" })
  posts!: Post[];
}
```

### The Generated DDL

With `synchronize: true`, the `post_tags` join table is automatically created. Here is the exact DDL.

**PostgreSQL:**

```sql
CREATE TABLE "post" (
  "id" SERIAL PRIMARY KEY,
  "title" VARCHAR(255) NOT NULL
);

CREATE TABLE "tag" (
  "id" SERIAL PRIMARY KEY,
  "name" VARCHAR(255) NOT NULL
);

-- Join table (auto-generated)
CREATE TABLE "post_tags" (
  "post_id" INTEGER NOT NULL,
  "tag_id" INTEGER NOT NULL,
  PRIMARY KEY ("post_id", "tag_id")
);

ALTER TABLE "post_tags"
  ADD CONSTRAINT "fk_post_tags_post_id"
  FOREIGN KEY ("post_id") REFERENCES "post" ("id");

ALTER TABLE "post_tags"
  ADD CONSTRAINT "fk_post_tags_tag_id"
  FOREIGN KEY ("tag_id") REFERENCES "tag" ("id");
```

**MySQL:**

```sql
CREATE TABLE `post` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`id`)
);

CREATE TABLE `tag` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`id`)
);

CREATE TABLE `post_tags` (
  `post_id` INT NOT NULL,
  `tag_id` INT NOT NULL,
  PRIMARY KEY (`post_id`, `tag_id`)
);

ALTER TABLE `post_tags`
  ADD CONSTRAINT `fk_post_tags_post_id`
  FOREIGN KEY (`post_id`) REFERENCES `post` (`id`);

ALTER TABLE `post_tags`
  ADD CONSTRAINT `fk_post_tags_tag_id`
  FOREIGN KEY (`tag_id`) REFERENCES `tag` (`id`);
```

Notice the join table has a **composite primary key** (`post_id`, `tag_id`), which ensures the same post-tag pair cannot exist twice.

A join table name belongs to one relation, because the schema gets one table per name. When `synchronize` builds the schema, `register()` rejects a second `@ManyToMany` that declares the same `joinTable.name` with other columns or for other tables, and `migrate:generate` rejects it before writing a migration. The two sides of one relation may each declare the table with the columns mirrored, but the usual form is `joinTable` on one side and `mappedBy` on the other.

### The Generated SELECT

```typescript
// Fetch post with tags
const post = await em.findOne(Post, {
  where: { id: 1 },
  relations: ["tags"],
});
console.log(post.tags); // [{ id: 1, name: "TypeScript" }, { id: 2, name: "ORM" }]
```

**Generated SQL (PostgreSQL):**

```sql
-- Step 1: Load the post
SELECT * FROM "post" WHERE "id" = 1;

-- Step 2: Load tags through the join table
SELECT "tag".*
FROM "tag"
INNER JOIN "post_tags" ON "post_tags"."tag_id" = "tag"."id"
WHERE "post_tags"."post_id" = 1;
```

The join table is queried to find which tag IDs belong to post #1, then those tags are loaded.

### Managing Join Table Data

The join table is not an entity. `attachRelation()` and `detachRelation()` add and remove one link in it. Both take the entity, the owner's key, the relation property and the related row's key, and both work from either side of the relation:

```typescript
// Link post 1 to tag 3; a link that is already there is left alone
await em.attachRelation(Post, 1, "tags", 3);

// Remove that link
await em.detachRelation(Post, 1, "tags", 3);
```

With `cascade` on the relation, `save()` links the rows of the collection as well ([Cascade on @ManyToMany](#cascade-on-manytomany)).

## Cascade -- Save/Delete with Parent

### Why Cascade Exists

Without cascade, saving a parent entity and its children requires multiple explicit calls:

```typescript
// Without cascade: you must save each child individually
const owner = await em.save(Owner, { name: "John" });
await em.save(Cat, { name: "Whiskers", ownerId: owner.id });
await em.save(Cat, { name: "Cheddar", ownerId: owner.id });
await em.save(Cat, { name: "Luna", ownerId: owner.id });
```

This is tedious and error-prone -- you might forget to save a child, or the parent save might succeed while a child save fails (leaving your data in an inconsistent state).

With cascade, you save the parent and the ORM automatically saves the children:

```typescript
// With cascade: children are saved automatically
const owner = await em.save(Owner, {
  name: "John",
  cats: [
    { name: "Whiskers" },
    { name: "Cheddar" },
    { name: "Luna" },
  ],
});
```

### How It Works

**Cascade** allows child entities to be automatically processed when saving or deleting the parent entity.

```typescript
// owner.entity.ts
@OneToMany(() => Cat, { mappedBy: "owner", cascade: ["insert"] })
cats!: Cat[];
```

With this setting, when saving an Owner, new Cats in the cats array are automatically INSERTed.

Without a cascade that saves (`"insert"` or `"update"`), a new Cat in `cats` (one with no primary key value) is not written, and the save reports it under the [`unknownWriteKeys`](./entity-manager-writes.md#the-unknownwritekeys-policy) policy. Cats that carry their key, such as a relation loaded with the owner and saved back, are left alone.

**Generated SQL (PostgreSQL):**

```sql
-- 1. Insert the owner
INSERT INTO "owner" ("name") VALUES ('John') RETURNING *;
-- Returns: { id: 1, name: 'John' }

-- 2. Automatically insert each cat with the owner's FK
INSERT INTO "cat" ("name", "owner_id") VALUES ('Whiskers', 1) RETURNING *;
INSERT INTO "cat" ("name", "owner_id") VALUES ('Cheddar', 1) RETURNING *;
INSERT INTO "cat" ("name", "owner_id") VALUES ('Luna', 1) RETURNING *;
```

Choose from the following cascade options.

| Option | Behavior |
|--------|----------|
| `"insert"` | INSERT children when saving parent |
| `"update"` | UPDATE children when modifying parent |
| `"delete"` | Remove children when removing the parent — see below for which methods cascade |
| `true` | Apply all three above |

`"remove"` is an alias of `"delete"`. The remove cascade follows the parent through every removal method: `delete()` and `deleteMany()` hard-delete the children first; `softDelete()` soft-deletes them and `restore()` revives the ones that were trashed with the parent. The soft-delete pair only reaches a child entity that carries `@DeletedAt` itself — a child without one has nothing to cascade to and is left untouched (only `delete()` / `deleteMany()` remove it). Each cascaded statement runs through the child's own method, so it fires the child's events and cascades further down.

You can combine them in an array.

```typescript
// Cascade only insert and delete
@OneToMany(() => Cat, { mappedBy: "owner", cascade: ["insert", "delete"] })
cats!: Cat[];

// Apply all cascades
@OneToMany(() => Comment, { mappedBy: "post", cascade: true })
comments!: Comment[];
```

### Cascade on @OneToOne

`cascade` works on both sides of a `@OneToOne`, with the same options. Which row is written first follows the join column:

```typescript
@Entity()
class User {
  // Owning side — the join column (profile_id) is on the user
  @OneToOne(() => Profile, { cascade: true })
  @RelationColumn({ name: "profile_id" })
  profile!: Relation<Profile> | null;

  // Inverse side — the join column (owner_id) is on the avatar
  @OneToOne(() => Avatar, { inverseSide: "owner", cascade: true })
  avatar!: Relation<Avatar> | null;
}

await em.save(User, { name: "alice", profile: { bio: "hi" }, avatar: { url: "a.png" } });
```

| | Owning side (`profile`) | Inverse side (`avatar`) |
|---|---|---|
| `save()` / `saveMany()` | The target is saved **first**; its key goes into the user's join column. | The counterpart is saved **after** the user, with the user's key in its join column. |
| `delete()` / `deleteMany()` | The target is deleted **after** the user rows, which reference it. | The counterpart is deleted **before** the user, like a OneToMany child. |
| `softDelete()` / `restore()` | Follows the user, for a target with `@DeletedAt`. | Same. |

`restore()` only revives the targets of users that were soft-deleted, as with OneToMany children. `delete()` removes a soft-deleted user as well, and its cascaded rows go with it — on both OneToOne sides and for OneToMany children alike.

Cascading on both sides is safe for an object graph that points back at the row being saved — `profile.user` set to the user itself, or each post in `user.posts` carrying `user`. A row already being saved further up the cascade is not saved again; the related row takes its key, and every row is written once.

### Cascade on @ManyToMany

With a cascade that saves (`"insert"`, `"update"` or `true`), `save()` and `saveMany()` link the rows a `@ManyToMany` collection holds. A row given as an object is saved first, so a new row is inserted and its key is written back onto the object. A bare key is linked as it is. The cascade works from either side of the relation.

```typescript
@Entity()
class Post {
  @ManyToMany(() => Tag, {
    cascade: true,
    joinTable: { name: "post_tags", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })
  tags!: Tag[];
}

const orm = await em.findOne(Tag, { where: { label: "orm" } });
await em.save(Post, { title: "Hello", tags: [orm, { label: "new" }, 7] });
// Inserts the "new" tag, then links the post to it, to orm and to tag 7
```

The cascade only adds links. A link that is already there is left alone, and a row left out of the collection stays linked: saving the post again with `tags: [orm]` does not unlink the other two. Remove a link with `detachRelation()`.

`"delete"` deletes no related row, since other owners may still link to it. Deleting the owner removes its links all the same, because the join table's foreign keys are `ON DELETE CASCADE`.

Without a cascade that saves, `save()` links nothing, and a new row in the collection is reported under the [`unknownWriteKeys`](./entity-manager-writes.md#the-unknownwritekeys-policy) policy. Versions through 3.0.0 accepted `cascade` on a `@ManyToMany` and did nothing with it.

### What Happens Without Cascade

Without `cascade: ["delete"]`, deleting a parent with children will fail (assuming FK constraints are enforced):

```sql
DELETE FROM "owner" WHERE "id" = 1;
-- ERROR: update or delete on table "owner" violates foreign key constraint
-- "fk_cat_owner_id_a1b2c3d4" on table "cat"
-- Detail: Key (id)=(1) is still referenced from table "cat".
```

You would need to delete the children first, then the parent:

```sql
DELETE FROM "cat" WHERE "owner_id" = 1;    -- delete children first
DELETE FROM "owner" WHERE "id" = 1;        -- then delete parent
```

With `cascade: ["delete"]`, the ORM does this automatically in the correct order.

> **Warning** `cascade: ["delete"]` is a powerful feature. Deleting a parent will delete all children, so be careful of unintended data loss. This is an ORM-level cascade (Stingerloom handles the ordering), which is different from the database-level `ON DELETE CASCADE` in FK constraints. Both achieve similar results, but the ORM cascade also triggers lifecycle hooks and event subscribers.

## Relation Loading Summary

Here's a summary of the three ways to fetch related data.

| Method | Configuration Location | Behavior | When to Use |
|--------|----------------------|----------|-------------|
| `relations` option | At `find()` call time | Load only the specified relations (JOIN or a separate query, see below) | When you want to load relations only when needed |
| `eager: true` | Decorator option | Always auto JOIN | When the relation is almost always needed |
| `lazy: true` | Decorator option | Query on property access | When the relation is rarely used |

```typescript
// Load multiple relations at once with the relations option
const user = await em.findOne(User, {
  where: { id: 1 },
  relations: ["profile", "posts"],
});
```

**Generated SQL (PostgreSQL):**

```sql
-- The eager relation (profile) is JOINed in the main query
SELECT
  "user".*,
  "profile".*
FROM "user"
LEFT JOIN "profile" ON "user"."profile_id" = "profile"."id"
WHERE "user"."id" = 1;

-- The OneToMany relation (posts) is loaded in a separate query
SELECT * FROM "post" WHERE "author_id" = 1;
```

ManyToOne relations and the owning side of OneToOne are loaded via LEFT JOIN (single query). OneToMany, ManyToMany and the inverse side of OneToOne are loaded in a separate query, because a JOIN would multiply the parent rows. That query matches related rows to each parent by the parent's primary key, so the primary key is fetched even when `select` leaves it out; see [select with relations](./entity-manager-querying.md#select-with-relations).

An entity reached through a relation is hydrated with the same properties `find()` gives it when you query it directly — its foreign-key shadow properties (`authorId`) and its `@ComputedColumn` values included, whether it was JOINed or loaded by the separate query.

A relation the read does not load is left off the entity, on the entity you queried and on the ones it reached. `null` is kept for a loaded relation with no related row, so an entity read with some of its relations can be saved back without clearing the foreign keys of the others.

### Nested Relations

A relation of a related entity is named with a dotted path, or with the object form, which nests the same option under each relation:

```typescript
// Each post with its comments, and each comment with its author and the author's team
const posts = await em.find(Post, {
  relations: ["comments.author.team", "tags"],
});

// The same read in the object form
const same = await em.find(Post, {
  relations: {
    comments: { relations: { author: { relations: ["team"] } } },
    tags: true,
  },
});
```

The two forms mix freely, at any level, and a relation named in several entries (`["comments", "comments.author"]`) is loaded once. `false` leaves a relation out, which is handy when the object is built conditionally.

**How the levels are read.** The top level is loaded exactly as above — to-one relations JOINed into the main statement, collections in their separate query. Every level below it is loaded after the rows are hydrated, with **one batched `IN (...)` query per relation per level**, whatever the number of parents:

```sql
-- relations: ["comments.author"] on 50 posts
SELECT ... FROM "post";                                          -- 1. the posts
SELECT ... FROM "comment" WHERE "post_id" IN (1, 2, ..., 50);    -- 2. their comments
SELECT ... FROM "user" WHERE "id" IN (7, 9, 12);                 -- 3. the comments' distinct authors
```

A level with nothing to load (no comments at all) issues no query for the levels under it.

Nested levels follow the same rules as the top level: a soft-deleted entity is left out unless the read passes `withDeleted`, and each related entity is scoped by its own tenant predicate under the `tenant_column` strategy. `find()`, `findOne()`, `findAndCount()`, `findWithPage()`, `findWithCursor()`, `stream()` and `explain()` all accept the nested forms, and a cached read is invalidated by writes to any table a nested level reads.

Every name is checked against the entity it is applied to. A misspelled segment is reported with the path that reached it:

```
InvalidQueryError: Unknown relation "autor" in "relations" for entity "Comment" (requested as "comments.autor").
Available relations: [post (ManyToOne), author (ManyToOne)]. Did you mean "author"?
```

> **Note** `eager: true` applies to the entity a read queries. The entities a nested level reaches load only the relations you name for them, so a deep tree never fans out on its own.

### Filtering, Ordering and Limiting a Relation

In the object form, a collection relation (`@OneToMany`, `@ManyToMany`) takes the same `where` and `orderBy` as the read itself, plus `take` / `skip` counted **per parent**:

```typescript
// Each post with its three highest-scored approved comments, each with its author
const posts = await em.find(Post, {
  relations: {
    comments: {
      where: { approved: true },
      orderBy: { score: "DESC" },
      take: 3,
      relations: { author: true },
    },
  },
});
```

| Option | Applies to | Effect |
|--------|-----------|--------|
| `where` | collections | Loads only the matching related rows. Every operator of the read's `where` works, including `OR` arrays. It filters the relation, not the parents — a post without approved comments is still returned, with `comments: []`. |
| `orderBy` | collections | Orders each parent's related rows. |
| `take` / `skip` | collections | Pages each parent's related rows in `orderBy` order (the related primary key when `orderBy` is not given). `take: 0` assigns empty collections without a query. |
| `withDeleted` | every relation | Overrides the read's `withDeleted` for this relation only — `true` includes its soft-deleted rows, `false` hides them. Relations nested under it follow their own setting, or the read's. |

Per-parent paging is one statement, not one per parent: the batched read ranks each parent's rows with a window function and keeps the requested range.

```sql
-- comments: { orderBy: { score: "DESC" }, take: 3 } on 50 posts
SELECT * FROM (
  SELECT ..., "post_id" AS "__stg_o2m_fk",
         ROW_NUMBER() OVER (PARTITION BY "post_id" ORDER BY "score" DESC, "id" ASC) AS "__stg_rn"
  FROM "comment" WHERE "post_id" IN (1, 2, ..., 50) AND "deleted_at" IS NULL
) AS "__stg_paged"
WHERE "__stg_paged"."__stg_rn" > 0 AND "__stg_paged"."__stg_rn" <= 3
ORDER BY "__stg_paged"."__stg_o2m_fk", "__stg_paged"."__stg_rn";
```

Window functions need MySQL 8.0+, MariaDB 10.2+ or SQLite 3.25+ (every supported PostgreSQL has them); on an older server `take` / `skip` throw `OrmError` with `UNSUPPORTED_OPERATION` instead of loading every row. The check reads the server version detected at connect time; when that detection failed, the ORM assumes support and an older server reports its own syntax error instead. `where` and `orderBy` work everywhere.

Paging ranks each parent's rows by `orderBy`, then by every column of the related primary key, so a page is stable for a composite key too. A batched read binds at most 900 parent keys per statement on SQLite and 10,000 elsewhere; a larger set is read in slices and merged, so a nested collection under a collection never exceeds the driver's bind-parameter cap.

The options are checked before any statement runs: a `where` / `orderBy` key that is not a column of the related entity throws `InvalidQueryError`, and `where`, `orderBy`, `take` or `skip` on a single-valued relation (`@ManyToOne`, `@OneToOne`) is rejected — filter the read itself for those.

### Choosing a Relation's Columns

`select` in a relation's entry reads only the columns you name of the related entity, in the same two forms the read's own `select` takes. It works on every relation kind, single-valued ones included, and at any depth:

```typescript
const posts = await em.find(Post, {
  relations: {
    author: { select: ["name"] },
    comments: { select: { body: true, score: true }, orderBy: { score: "DESC" }, take: 3 },
  },
});
// posts[0].author   → User { id: 7, name: "Alice" }
// posts[0].comments → [Comment { id: 31, body: "...", score: 12 }, ...]
```

```sql
SELECT "post"."id", "post"."title", ..., "author"."id" AS "author_id", "author"."name" AS "author_name"
FROM "post" LEFT JOIN "user" AS "author" ON "post"."author_id" = "author"."id";
SELECT "id", "body", "score_points", "post_id" AS "__stg_o2m_fk" FROM "comment" WHERE ...;
```

Some columns are read whatever `select` says, because the read needs them:

- the related entity's primary key: it tells a JOINed row from a missing one, and relations nested under it are matched by it;
- the join column of each to-one relation loaded under it: `author: { select: ["name"], relations: { team: true } }` reads the author's `team_id`;
- the discriminator of an inheritance hierarchy, so each row is still built as its subclass.

They stay on the returned objects, like the key a read's own `select` gets for `relations`. A related entity whose rows come from the UNION of a `TABLE_PER_CLASS` hierarchy reads every column, and the root of a `JOINED` hierarchy reads each subclass's own columns, as `find()` on those entities does.

`select` names the related entity's columns. A name that is not one throws `InvalidQueryError` before any statement runs, and so does a `select` that names nothing. To load a relation of the related entity, nest it under `relations` with its own `select`.

The result type follows it: the relation is typed with the selected properties and the related entity's methods, at any depth, and keeps the declared `null`. A lazy (`Promise`-typed) relation keeps its declared type.

```typescript
posts[0].author?.name;   // string
posts[0].author?.email;  // compile error: not selected
```

### Counting Related Rows (withCount)

"Each post with its number of comments" should not load every comment. `withCount` writes the number of rows a collection relation (`@OneToMany`, `@ManyToMany`) holds onto each entity the read returns. Key it by the property the count goes to — a `number` property the entity declares besides its columns — and name the relation, or pass `{ relation, where, withDeleted }` to count only some of its rows:

```typescript
@Entity()
export class Post {
  // ...columns and relations...
  @OneToMany(() => Comment, { mappedBy: "post" })
  comments!: Comment[];

  commentCount?: number;   // not a column — withCount writes it
  approvedCount?: number;
}

const posts = await em.find(Post, {
  withCount: {
    commentCount: "comments",
    approvedCount: { relation: "comments", where: { approved: true } },
  },
});
posts[0].commentCount;   // 12 — 0 for a post without comments
```

Each count is one batched statement, whatever the number of posts:

```sql
SELECT "post_id" AS "__stg_count_key", COUNT(*) AS "__stg_count"
FROM "comment"
WHERE "post_id" IN (1, 2, ..., 50) AND "approved" = true AND "deleted_at" IS NULL
GROUP BY "post_id";
```

The rows counted are the rows loading the relation would attach: the count's `where` (relation filters such as `{ likes: { some: {} } }` included), soft-deleted rows left out unless the count's or the read's `withDeleted` includes them, the related entity's tenant scope under `tenant_column`, and only the subtype of a `SINGLE_TABLE` child. A `ManyToMany` is counted through its join table.

`find()`, `findOne()`, `findAndCount()`, `findWithPage()`, `findWithCursor()` and `stream()` take `withCount`. Under `relations`, it counts on the related entities, at any depth and on single-valued relations too:

```typescript
const users = await em.find(User, {
  withCount: { postCount: "posts" },
  relations: {
    posts: { withCount: { commentCount: "comments" } },
  },
});
users[0].posts[0].commentCount;
```

The option is checked before any statement runs. A relation that is not a collection, a property the entity already uses for a column or a relation, a `where` key that is not a column of the counted entity, and an entity whose primary key has more than one column throw `InvalidQueryError`. A `select` that leaves out the primary key gets it added, as for `relations`, since each count is matched to its entity by that key.

## Next Steps

Now that you've set up relationships between entities, it's time to learn various ways to manipulate data.

- [EntityManager](./entity-manager.md) -- find, save, delete, aggregation, pagination
- [Query Builder](./query-builder.md) -- When you need complex SQL like JOIN, GROUP BY
- [Transactions](./transactions.md) -- When you need to group multiple operations into one
