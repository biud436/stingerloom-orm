# Table Per Class Inheritance (TPC)

## 1. What is Table Per Class Inheritance?

**Table Per Class** (also called Concrete Table Inheritance) maps each entity in the hierarchy to its own independent table that contains ALL columns -- both inherited and class-specific. Think of it like each family member living in a completely separate house, each with their own copy of the shared furniture. There is no shared space at all. No foreign keys link parent and child tables, no discriminator column is stored physically, and no JOINs are needed for single-entity queries.

## 2. The Schema

Each entity gets a fully self-contained table. The parent's columns (`id`, `amount`) are duplicated in every child table.

**PostgreSQL DDL:**

```sql
CREATE TABLE "payment" (
  "id" SERIAL PRIMARY KEY,
  "amount" INTEGER NOT NULL
);

CREATE TABLE "credit_card_payment" (
  "id" SERIAL PRIMARY KEY,
  "amount" INTEGER NOT NULL,
  "cardNumber" VARCHAR(255) NOT NULL
);

CREATE TABLE "bank_transfer_payment" (
  "id" SERIAL PRIMARY KEY,
  "amount" INTEGER NOT NULL,
  "bankCode" VARCHAR(255) NOT NULL
);
```

**MySQL DDL:**

```sql
CREATE TABLE `payment` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `amount` INT NOT NULL,
  PRIMARY KEY (`id`)
);

CREATE TABLE `credit_card_payment` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `amount` INT NOT NULL,
  `cardNumber` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`id`)
);

CREATE TABLE `bank_transfer_payment` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `amount` INT NOT NULL,
  `bankCode` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`id`)
);
```

Notice three things:

1. There are **no foreign keys** between the three tables. They are completely independent.
2. The columns `id` and `amount` are **duplicated** in every table. Each table is self-sufficient.
3. There is **no discriminator column** physically stored. When querying polymorphically, the ORM synthesizes one on-the-fly using `UNION ALL`.

## 3. Entity Definition

```typescript
// payment.entity.ts
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  Inheritance,
  DiscriminatorColumn,
} from "@stingerloom/orm";

@Entity()
@Inheritance({ strategy: "TABLE_PER_CLASS" })
@DiscriminatorColumn({ name: "payment_type", type: "varchar", length: 50 })
export class Payment {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  amount!: number;
}
```

```typescript
// credit-card-payment.entity.ts
import { Entity, Column, DiscriminatorValue } from "@stingerloom/orm";
import { Payment } from "./payment.entity";

@Entity()
@DiscriminatorValue("credit_card")
export class CreditCardPayment extends Payment {
  @Column()
  cardNumber!: string;
}
```

```typescript
// bank-transfer-payment.entity.ts
import { Entity, Column, DiscriminatorValue } from "@stingerloom/orm";
import { Payment } from "./payment.entity";

@Entity()
@DiscriminatorValue("bank_transfer")
export class BankTransferPayment extends Payment {
  @Column()
  bankCode!: string;
}
```

Notice that each child class uses `@Entity()` without specifying a `name` -- the table name defaults to the snake_case of the class name (e.g., `CreditCardPayment` becomes `credit_card_payment`). Unlike STI, TPC children do **not** share the parent's table name. Each class lives in its own table.

The `@DiscriminatorColumn` decorator is still applied to the root entity, but for TPC the discriminator is not stored in the database. It is used only by the ORM to synthesize a virtual column during polymorphic `UNION ALL` queries.

## 4. INSERT -- Direct Insert

```typescript
const cc = await em.save(CreditCardPayment, {
  amount: 100,
  cardNumber: "4111-1111-1111-1111",
});
```

**Generated SQL (PostgreSQL):**

```sql
INSERT INTO "credit_card_payment" ("amount", "cardNumber")
VALUES (100, '4111-1111-1111-1111')
RETURNING *;
```

**Raw SQL result:**

| id | amount | cardNumber          |
|----|--------|---------------------|
| 1  | 100    | 4111-1111-1111-1111 |

**Deserialized TypeScript object:**

```typescript
CreditCardPayment {
  id: 1,
  amount: 100,
  cardNumber: "4111-1111-1111-1111"
}
```

This is the simplest INSERT of all three strategies. There is no parent table to insert into (unlike TPT), no discriminator column to set (unlike STI). One row goes into one table. That is it.

A bank transfer works the same way -- single INSERT into `bank_transfer_payment`:

```typescript
const bt = await em.save(BankTransferPayment, {
  amount: 200,
  bankCode: "SWIFT123",
});
// BankTransferPayment { id: 1, amount: 200, bankCode: "SWIFT123" }
```

## 5. SELECT -- Querying a Child Entity

When you query a child entity, the ORM queries its own table directly. No JOINs, no subqueries, no union.

```typescript
const cards = await em.find(CreditCardPayment, {});
```

**Generated SQL (PostgreSQL):**

```sql
SELECT "id", "amount", "cardNumber"
FROM "credit_card_payment";
```

**Raw SQL result:**

| id | amount | cardNumber          |
|----|--------|---------------------|
| 1  | 100    | 4111-1111-1111-1111 |

**Deserialized TypeScript object:**

```typescript
[
  CreditCardPayment {
    id: 1,
    amount: 100,
    cardNumber: "4111-1111-1111-1111"
  }
]
```

This is the fastest SELECT of all three strategies -- direct table access with no JOINs and no discriminator filtering. The database does not touch any other table.

## 6. SELECT -- Polymorphic Query (Root Entity) with UNION ALL

This is where TPC gets interesting. When you query the root entity `Payment`, the ORM must combine rows from **all** tables in the hierarchy. It does this with a `UNION ALL` query, padding missing columns with `NULL`.

```typescript
const all = await em.find(Payment, {});
```

**Generated SQL (PostgreSQL):**

```sql
SELECT * FROM (
  SELECT "id", "amount", NULL AS "cardNumber",
         (SELECT "bankCode" FROM "bank_transfer_payment" WHERE FALSE) AS "bankCode",
         'Payment' AS "payment_type"
  FROM "payment"
  UNION ALL
  SELECT "id", "amount", "cardNumber", NULL AS "bankCode",
         'credit_card' AS "payment_type"
  FROM "credit_card_payment"
  UNION ALL
  SELECT "id", "amount", NULL AS "cardNumber", "bankCode",
         'bank_transfer' AS "payment_type"
  FROM "bank_transfer_payment"
) "_tpc";
```

Notice five things:

1. Each sub-SELECT lists **every** column from the entire hierarchy. If a table does not have a column, `NULL` is used as a placeholder.
2. A virtual `"payment_type"` column is synthesized using the `@DiscriminatorValue` string. This column does not exist in any table -- it is created on-the-fly.
3. The entire UNION is wrapped in a subquery aliased as `"_tpc"`.
4. The root entity (`Payment`) is included as a sub-SELECT too, with `NULL` for child-specific columns.
5. On PostgreSQL, the first sub-SELECT pads `bankCode` with a zero-row read of the column instead of a bare `NULL`. PostgreSQL types a UNION's columns pairwise from the left, so two bare `NULL`s ahead of the first table that holds a column resolve to `text` -- and a numeric, date or boolean column in a later table then fails the query with `UNION types text and integer cannot be matched`. The read carries the column's own type. It is emitted only for a column whose first holder is the third table or later; MySQL and SQLite always get a plain `NULL`.

**Raw SQL result:**

| id | amount | cardNumber          | bankCode | payment_type  |
|----|--------|---------------------|----------|---------------|
| 1  | 50     | NULL                | NULL     | Payment       |
| 1  | 100    | 4111-1111-1111-1111 | NULL     | credit_card   |
| 1  | 200    | NULL                | SWIFT123 | bank_transfer |

**Deserialized TypeScript object:**

```typescript
[
  Payment { id: 1, amount: 50 },
  CreditCardPayment { id: 1, amount: 100, cardNumber: "4111-1111-1111-1111" },
  BankTransferPayment { id: 1, amount: 200, bankCode: "SWIFT123" }
]
```

The `ResultTransformer.toPolymorphicEntities()` method reads the synthesized `payment_type` column, looks up the matching entity class from the discriminator map, and instantiates the correct subclass. Each object in the returned array is a proper `instanceof` its respective class.

A read of the root can filter, order and aggregate by a subclass's property -- `em.find(Payment, { where: { cardNumber: "4111-1111-1111-1111" } })` -- including one whose column has another name (`@Column({ name: "card_number" })`): the root maps its subclasses' properties to the UNION's columns on every read path, the query builder included.

### Why UNION ALL Is Slow

Let's break down why this query can be expensive.

**How UNION ALL works:** UNION ALL concatenates the results of each SELECT statement. The database engine must **scan each participating table independently**. In the example above, it reads all three tables: `payment`, `credit_card_payment`, and `bank_transfer_payment`.

**Why full scans happen:** With STI or TPT, the database works with one table (or a pair of JOINed tables) and can use indexes to fetch only the rows it needs. But TPC polymorphic queries are different. When you run `em.find(Payment, {})`, the ORM cannot know in advance which child tables contain data, so it must **scan every child table without exception**. With 3 child types, that is 3 table scans. With 10 child types, 10 table scans. If each table has 1 million rows, a single polymorphic query reads millions of rows.

**WHERE clauses don't fully help:** Even with `em.find(Payment, { where: { amount: 100 } })`, the database applies the WHERE clause independently to each SELECT in the UNION ALL. It searches `amount = 100` in all three tables separately, then combines the results. Indexes within each table help, but the overhead of **repeating the search across N tables** is unavoidable. By contrast, STI searches one table once and is done.

::: warning
**Bottom line:** TPC is best when `em.find(ChildEntity, {})` (querying a specific child type) is the common case, and `em.find(Payment, {})` (polymorphic queries across the whole hierarchy) is rare. Child-specific queries are the fastest of all three strategies (direct table, no JOINs), but polymorphic queries are the slowest. Understand this trade-off before choosing TPC.
:::

### Relations on the Root

Every concrete table repeats the relations it inherits. With a `@ManyToOne` on `Payment`, each of the three tables gets its own `store_id` column and foreign key, and a subclass can declare relations of its own next to them.

```typescript
@Entity()
@Inheritance({ strategy: "TABLE_PER_CLASS" })
@DiscriminatorColumn({ name: "payment_type", type: "varchar", length: 50 })
export class Payment {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  amount!: number;

  @ManyToOne(() => Store, (store) => store.payments)
  @RelationColumn({ name: "store_id" })
  store!: Store | null;
}
```

The UNION carries each table's join columns like its other columns, so every instance a root read returns has its `storeId`, a `where` can name it, and `relations` JOINs onto the UNION:

```typescript
const payments = await em.find(Payment, {
  where: { storeId: 1 },
  relations: ["store"],
});
// [CreditCardPayment { id: 1, amount: 100, storeId: 1, cardNumber: "4111-...", store: Store { id: 1, ... } }, ...]
```

**Generated SQL (PostgreSQL):**

```sql
SELECT "_tpc".*, "store"."id" AS "store__id", "store"."name" AS "store__name"
FROM (
  SELECT "id", "amount", "store_id", NULL AS "cardNumber", ... FROM "payment"
  UNION ALL
  SELECT "id", "amount", "store_id", "cardNumber", ... FROM "credit_card_payment"
  UNION ALL
  SELECT "id", "amount", "store_id", NULL AS "cardNumber", ... FROM "bank_transfer_payment"
) "_tpc"
LEFT JOIN "store" AS "store" ON "_tpc"."store_id" = "store"."id"
WHERE "_tpc"."store_id" = $1;
```

Each instance keeps only the columns its own table holds -- a `CreditCardPayment` has no `bankCode`, and no key of a relation only `BankTransferPayment` declares. The same holds for `findOne()`, `findWithCursor()`, `count()` and the other aggregates, and for the QueryBuilder's `loadRelation()` / `leftJoinRelationAndSelect()`.

The other direction reads the whole hierarchy too: `Store`'s `@OneToMany(() => Payment, { mappedBy: "store" })` loads from the same UNION, so `em.find(Store, { relations: ["payments"] })` returns each store's credit card and bank transfer payments, each as its subclass. An inverse `@OneToOne` targeting the root works the same way. The query builder reads the same UNION when it joins either relation, and in `whereHas()`, `whereNotHas()` and `withCount()`.

Three limits follow from the layout:

- **A root read loads the root's relations only.** A relation a subclass declares is not in the root's `relations` (it is rejected as unknown); its join column still comes back on that subclass's instances, and `em.find(Subclass, { relations: [...] })` loads it.
- **A foreign key cannot reference a UNION.** A `@ManyToOne` whose target is the root itself references the root's own table, so it can point only at instances of the root class -- not at a `CreditCardPayment`, which lives in another table. The database refuses such a row, and the same goes for the join table of a `@ManyToMany` that targets the root. With `createForeignKeyConstraints: false` a `@ManyToOne` or `@OneToOne` stores the key, but a key alone does not say which table it is from (see [ID Conflicts](#_15-id-conflicts)).
- **PostgreSQL cannot lock a UNION.** `forUpdate()` on a query builder that reads or joins the UNION fails with `FOR UPDATE is not allowed with UNION/INTERSECT/EXCEPT`. To lock the stores that have payments, filter with `whereHas("payments")` instead of a join: the rows of its subquery are not locked.

## 7. SELECT -- With findOne

```typescript
const card = await em.findOne(CreditCardPayment, {
  where: { id: 1 },
});
```

**Generated SQL (PostgreSQL):**

```sql
SELECT "id", "amount", "cardNumber"
FROM "credit_card_payment"
WHERE "id" = 1
LIMIT 1;
```

**Raw SQL result:**

| id | amount | cardNumber          |
|----|--------|---------------------|
| 1  | 100    | 4111-1111-1111-1111 |

**Deserialized TypeScript object:**

```typescript
CreditCardPayment {
  id: 1,
  amount: 100,
  cardNumber: "4111-1111-1111-1111"
}
```

This is identical to a non-inheritance `findOne`. Since TPC children have their own table, no extra logic is needed.

## 8. SELECT -- With QueryBuilder

The `SelectQueryBuilder` **fully supports** TPC inheritance, including polymorphic queries.

**Child entity query:**

```typescript
const cards = await em
  .createQueryBuilder(CreditCardPayment, "cc")
  .where("amount", 100)
  .getMany();
```

**Generated SQL (PostgreSQL):**

```sql
SELECT "cc".*
FROM "credit_card_payment" "cc"
WHERE "cc"."amount" = $1;
```

**Deserialized result:**

```typescript
[
  CreditCardPayment {
    id: 1,
    amount: 100,
    cardNumber: "4111-1111-1111-1111"
  }
]
```

Child queries work naturally -- the builder queries the child's own table directly with no extra logic.

**Polymorphic root entity query:**

```typescript
const all = await em
  .createQueryBuilder(Payment, "p")
  .getMany();
```

**Generated SQL (PostgreSQL):**

```sql
SELECT * FROM (
  SELECT "id", "amount", NULL AS "cardNumber",
         (SELECT "bankCode" FROM "bank_transfer_payment" WHERE FALSE) AS "bankCode",
         'Payment' AS "payment_type"
  FROM "payment"
  UNION ALL
  SELECT "id", "amount", "cardNumber", NULL AS "bankCode",
         'credit_card' AS "payment_type"
  FROM "credit_card_payment"
  UNION ALL
  SELECT "id", "amount", NULL AS "cardNumber", "bankCode",
         'bank_transfer' AS "payment_type"
  FROM "bank_transfer_payment"
) "_tpc";
```

**Deserialized result:**

```typescript
[
  Payment { id: 1, amount: 50 },
  CreditCardPayment { id: 1, amount: 100, cardNumber: "4111-1111-1111-1111" },
  BankTransferPayment { id: 1, amount: 200, bankCode: "SWIFT123" }
]
// Each element is the correct subclass instance -- instanceof checks work.
```

The QueryBuilder automatically generates the UNION ALL subquery with NULL padding and a virtual discriminator column. The `ResultTransformer.toPolymorphicEntities()` method reads the synthesized discriminator and instantiates the correct subclass, just like `em.find()`. All QueryBuilder methods (`getMany()`, `getOne()`, `getCount()`, `exists()`) support TPC polymorphic deserialization.

::: warning
The same UNION ALL performance considerations apply to QueryBuilder polymorphic queries as to `em.find()`. See [Section 6](#_6-select-polymorphic-query-root-entity-with-union-all) for details on why this can be slow at scale.
:::

## 9. SELECT -- With WriteBuffer

The WriteBuffer (Unit of Work plugin) delegates to `EntityManager` internally, so inheritance strategies work transparently. The identity map correctly tracks subclass instances.

```typescript
import { bufferPlugin } from "@stingerloom/orm";

// Enable the buffer plugin
em.extend(bufferPlugin());

const buf = em.buffer();

// Find child entities -- queries credit_card_payment table
const cards = await buf.find(CreditCardPayment, {});
// cards are now tracked in the identity map

// Polymorphic find -- UNION ALL across all tables
const all = await buf.find(Payment, {});
// all contains correct subclass instances (CreditCardPayment, BankTransferPayment, etc.)

// Modify a tracked entity
cards[0].amount = 999;

// Flush changes -- UPDATE hits credit_card_payment table only
const result = await buf.flush();
// result.updates === 1
```

**Generated SQL on `buf.flush()` (PostgreSQL):**

```sql
UPDATE "credit_card_payment"
SET "amount" = 999
WHERE "id" = 1;
```

The dirty tracking detects which properties changed and flushes an UPDATE to the correct child table.

## 10. UPDATE -- Direct Update

```typescript
const cc = await em.findOne(CreditCardPayment, {
  where: { id: 1 },
});

cc.amount = 200;
cc.cardNumber = "9999-9999-9999-9999";

await em.save(CreditCardPayment, cc);
```

**Generated SQL (PostgreSQL):**

```sql
UPDATE "credit_card_payment"
SET "amount" = 200, "cardNumber" = '9999-9999-9999-9999'
WHERE "id" = 1;
```

A single UPDATE on the child's own table. Unlike TPT (which must update both the parent and child table), TPC only touches one table because all columns live there.

## 11. DELETE -- Direct Delete

```typescript
await em.delete(CreditCardPayment, { id: 1 });
```

**Generated SQL (PostgreSQL):**

```sql
DELETE FROM "credit_card_payment"
WHERE "id" = 1;
```

A single DELETE from the child's own table. No cascade to a parent table (there is none to cascade to).

## 12. Root Operations Across the Hierarchy

The root table of a TPC hierarchy holds only rows of the root class itself. Every operation that targets the root class therefore spans the **whole hierarchy**: reads run over the same `UNION ALL` that `find()` uses, and writes run once per concrete table with the affected counts summed.

```typescript
await em.count(Payment);                                    // rows of every subtype
await em.sum(Payment, "amount");                            // over every subtype
await em.findAndCount(Payment, { where: { amount: { gte: 100 } } });
await em.findWithCursor(Payment, { take: 20 });             // pages the whole hierarchy
await em.updateMany(Payment, { status: "settled" }, { where: { status: "pending" } });
await em.softDelete(Payment, { status: "void" });
await em.delete(Payment, { amount: 0 });                    // one DELETE per concrete table
```

| Operation on the root class | Behavior |
|-----------------------------|----------|
| `find` / `findOne` / `findBy` / `stream` | `UNION ALL` over every concrete table, subclass instances via the discriminator |
| `count` / `exists` / `sum` / `avg` / `min` / `max` | Aggregate over the same `UNION ALL` |
| `findAndCount` / `findWithPage` | Rows and total both come from the hierarchy |
| `findWithCursor` | Pages the hierarchy. The keyset is `(order column, id, discriminator)`, so two subtypes sharing an `id` are never skipped or repeated |
| `createQueryBuilder(Root, alias)` | `UNION ALL` FROM source, `getCount()` included |
| `leftJoin(Root, alias, on)` and the other entity joins | JOIN over the same `UNION ALL`. An ON condition that equates the root's whole primary key joins the root's own table, as a `@ManyToOne` does |
| `updateMany` / `update` / `increment` / `decrement` | Same `SET ... WHERE` runs once per concrete table; `affected` is the sum |
| `softDelete` / `restore` | Stamps or clears `@DeletedAt` in every concrete table |
| `delete` / `deleteMany` | One `DELETE` per concrete table; `affected` is the sum |
| `updateMany` with `orderBy` / `limit` | Rejected with `OrmError` (`UNSUPPORTED_OPERATION`): a limit applies per statement and has no hierarchy-wide meaning. Run it on a concrete subclass instead |
| `save` on the root class | Writes an object of a subclass to that subclass's table, and any other object to the root table ([Saving a Subclass Through the Root](./inheritance-mapping.md#saving-a-subclass-through-the-root)) |

Each per-table statement runs inside the same transaction, so a root-level `delete()` either removes the matching rows from every table or from none.

## 13. Pros and Cons

| | Pros | Cons |
|---|------|------|
| **Child queries** | Fastest SELECT -- direct table, no JOINs | -- |
| **INSERT** | Single INSERT, simplest of all strategies | -- |
| **UPDATE** | Single UPDATE, one table only | -- |
| **DELETE** | Single DELETE, one table only | -- |
| **Schema** | Each table is self-contained and easy to understand | Columns are duplicated across tables |
| **Polymorphic query** | -- | Requires UNION ALL (scans all tables, slow at scale) |
| **Schema changes** | -- | Adding a shared column requires ALTER TABLE on every child table |
| **Data integrity** | -- | No FK constraints between parent and child |
| **ID uniqueness** | -- | Auto-increment IDs can overlap across tables (see Section 15) |

## 14. When to Use TPC

Use TPC when each child type is queried independently and polymorphic queries are rare.

Good candidates: audit/log tables where each event type has very different fields, entities with high query volume where JOIN cost (TPT) or discriminator filtering (STI) is unacceptable, and hierarchies where shared fields are a small fraction of the total.

Bad candidates: systems that frequently need "give me all payments" (the UNION ALL cost adds up), and systems that enforce cross-type FK constraints (since tables are independent, you cannot create a FK that references "any payment").

## 15. ID Conflicts

::: warning
Since tables are independent, auto-increment IDs can overlap. `CreditCardPayment` with `id=1` and `BankTransferPayment` with `id=1` are **different rows** in different tables. When you mix results from a polymorphic query, two objects may share the same `id` value but represent completely different records.

TPC does not guarantee primary-key uniqueness across subtypes, and the ORM does not enforce it. The consequences on the root class are:

- `findOne(Payment, { where: { id: 1 } })` returns the first matching subtype's row. When more than one subtype matches, the ORM logs a warning once per root entity and still returns the first row.
- `count(Payment, { id: 1 })` counts one row per matching subtype.
- `delete(Payment, { id: 1 })` and `deleteMany(Payment, [1])` remove the key from every concrete table that has it. The write buffer's `remove(payment)` and `orphanRemoval` start from an object, so they delete from the table of its class only.

Query the concrete subclass when the key alone must identify one row.

When a TPC root with subclasses has an auto-increment primary key, `register()` logs a warning once that names the root and the key column. The key is still created as declared.

If your application needs globally unique IDs across the hierarchy, use `@PrimaryGeneratedColumn("uuid")` instead of auto-increment:

```typescript
@PrimaryGeneratedColumn("uuid")
id!: string;
```

This generates random UUIDv4 values that are unique across all tables, eliminating the overlap problem. Use `@PrimaryGeneratedColumn("uuid-v7")` if you also want the keys to sort by creation time.
:::

## 16. Next Steps

- [Inheritance Mapping Overview](./inheritance-mapping.md) -- Compare all three strategies (STI, TPT, TPC) side by side
- [EntityManager](./entity-manager.md) -- find, save, delete, aggregation, pagination
- [Query Builder](./query-builder.md) -- Complex queries with JOIN, GROUP BY, subqueries
- [Write Buffer](./write-buffer.md) -- Unit of Work pattern with identity map and dirty tracking
- [Relations](./relations.md) -- @ManyToOne, @OneToMany, @ManyToMany, @OneToOne
