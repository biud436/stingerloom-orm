# Composite Foreign Keys

A relation to an entity whose primary key has several columns needs one foreign key column for each key column. Declare those columns as a list in `@RelationColumn`. Each entry names one column and the target column it holds.

```typescript
import { Entity, PrimaryColumn, PrimaryGeneratedColumn, Column, ManyToOne, OneToMany, RelationColumn } from "@stingerloom/orm";

@Entity()
export class Order {
  @PrimaryColumn({ type: "varchar", length: 8 })
  region!: string;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @OneToMany(() => Line, { mappedBy: "order" })
  lines!: Line[];
}

@Entity()
export class Line {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => Order, (order) => order.lines)
  @RelationColumn([
    { name: "order_region", referencedColumn: "region" },
    { name: "order_no", referencedColumn: "orderNo" },
  ])
  order!: Order | null;
}
```

Orders `("kr", 1)` and `("kr", 2)` share their region. Every read, write and cascade of `order` matches both columns, so the lines of one never mix with the lines of the other.

The other relation pages assume a single-column key, and what they describe works the same with a list, apart from the [limits](#limits) at the end of this page: [Relations](./relations.md) covers declaring and loading relations, [Cascade](./relations.md#cascade-save-delete-with-parent) the cascades, and [Write Buffer](./write-buffer.md) the Unit of Work.

## Declaring the Columns

- **Which relations:** `@ManyToOne` and the owning side of `@OneToOne`. The `@OneToMany` and the inverse `@OneToOne` that point back at them need nothing extra. `@ManyToMany` does not accept an entity with a composite primary key on either side.
- **Every entry:** `name` and `referencedColumn` are required. `referencedColumn` may name the target's column (`order_no`) or its property (`orderNo`).
- **The whole key:** the list names every primary key column of the target once. A key that covers part of the primary key, or another column, is rejected at `register()` with a `SCHEMA_ERROR`.
- **Types:** each column takes the type of the target column it holds, unless its entry gives a `type`. Each column is nullable unless its entry sets `nullable: false`.
- **Options that name one column:** the relation's `references` option and `fkProperty` are rejected with such a list, because no single column or property stands for the key.

A one-entry list is the same as passing that entry alone.

When `synchronize` builds the schema, a relation that keeps one column against a composite primary key is rejected at `register()`. The error message shows the list to declare instead.

## The Generated DDL

The constraint spans every column, in the order of the target's primary key. A list that names the columns in another order gets the same constraint, because MySQL and MariaDB accept a foreign key only in the order of the key it references.

```sql
CREATE TABLE "line" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "order_region" TEXT(8) NULL,
  "order_no" INTEGER NULL,
  CONSTRAINT "fk_line_1c785028" FOREIGN KEY ("order_region", "order_no")
    REFERENCES "order" ("region", "order_no")
);
```

An owning `@OneToOne` also gets one unique index over all of its columns, so one order has at most one owner. `migrate:generate` writes the same constraint when it creates the table.

## Reading and Writing the Columns

A column the entity declares with `@Column` is read and written under that property. A column it does not declare is read and written under its column name.

```typescript
const [line] = await em.find(Line);
// On the entity, though not on the class type
(line as any).order_region; // "kr"
(line as any).order_no;     // 2
```

Declare a `@Column` for a column you want typed on the class:

```typescript
@Column({ type: "varchar", length: 8, name: "order_region", nullable: true })
orderRegion!: string | null;

@Column({ type: "int", name: "order_no", nullable: true })
orderNo!: number | null;

@ManyToOne(() => Order, (order) => order.lines)
@RelationColumn([
  { name: "order_region", referencedColumn: "region" },
  { name: "order_no", referencedColumn: "orderNo" },
])
order!: Order | null;
```

To set the key through the relation, give it the related entity, or an object with its key properties. `null` clears every column, apart from the [shared columns](#shared-columns).

```typescript
await em.save(Line, { order: { region: "kr", orderNo: 2 } });
await em.save(Line, { id: 1, order: null });
```

A bare value such as `order: 2` cannot stand for a key over several columns. A related object that gives only some of the key properties cannot either. Both are rejected with an `InvalidQueryError`.

## Key Columns in the Primary Key

The join columns can also be part of the entity's own primary key. The order item below is identified by its store, its order number and its line number, and it belongs to the order the first two name. Declare those columns once, with `@PrimaryColumn`, and give the relation the same column names.

```typescript
@Entity()
export class StoreOrder {
  @PrimaryColumn({ type: "int", name: "store_id" })
  storeId!: number;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @OneToMany(() => OrderItem, { mappedBy: "order", cascade: true })
  items!: OrderItem[];
}

@Entity()
export class OrderItem {
  @PrimaryColumn({ type: "int", name: "store_id" })
  storeId!: number;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @PrimaryColumn({ type: "int", name: "line_no" })
  lineNo!: number;

  @ManyToOne(() => StoreOrder, (order) => order.items)
  @RelationColumn([
    { name: "store_id", referencedColumn: "storeId", nullable: false },
    { name: "order_no", referencedColumn: "orderNo", nullable: false },
  ])
  order!: StoreOrder;
}
```

The table gets one primary key over `store_id`, `order_no` and `line_no`, and one foreign key over `store_id` and `order_no`. Store 1 and store 2 can both have an order 42, and the database rejects an item whose order does not exist in its store. The key properties and the relation write the same columns, so they must agree, as [Shared Columns](#shared-columns) describes. A cascade that inserts new items fills their `store_id` and `order_no` from the order.

## Shared Columns

A join column is shared when the entity's primary key, or the key of another relation, holds it too. A shared column is written once. Clearing one relation does not clear it, and a related entity that gives it another value is rejected.

Tables that keep the rows of several tenants often start every key with the tenant. Each category below is identified by its tenant and its id, and its parent belongs to the same tenant:

```typescript
@Entity()
export class Category {
  @PrimaryColumn({ type: "int", name: "tenant_id" })
  tenantId!: number;

  @PrimaryColumn({ type: "int" })
  id!: number;

  @ManyToOne(() => Category, (category) => category.children)
  @RelationColumn([
    { name: "tenant_id", referencedColumn: "tenantId" },
    { name: "parent_id", referencedColumn: "id" },
  ])
  parent!: Category | null;

  @OneToMany(() => Category, { mappedBy: "parent", cascade: true })
  children!: Category[];
}
```

- **Clearing:** `parent: null` writes NULL to `parent_id` only. `tenant_id` keeps its value, because it identifies the row. The databases do not check a foreign key with a NULL column, and the relation reads as `null`. When every column of a relation is shared, like the order of an order item above, `null` changes nothing.
- **A value that disagrees:** a related entity must give a shared column the value the primary key property gives it, and the value the related entity of the other relation gives it. Otherwise the write fails with an `InvalidQueryError`. Saving category `(1, 11)` with `parent: { tenantId: 2, id: 20 }` would move it to `(2, 11)`, so it is rejected. So is adding it to the `children` of category `(2, 20)`. `save()`, `saveMany()`, `insertMany()`, `upsert()`, `batchUpsert()`, the cascades and the write buffer all check this.
- **A new row:** a row that leaves a shared primary key property unset takes the value from the related entity. A cascade that inserts children gives each child the tenant of its parent.
- **Two relations:** a line whose order and product both belong to its tenant holds `tenant_id` in both keys. `order: null` leaves `tenant_id` to the product, and an order and a product of different tenants are rejected.

A `@Column` that only repeats a join column, like `orderRegion` above, is not shared. The related entity's value overrides it.

## Without Decorators

`defineEntity()` and `EntitySchema` take the same list in `relationColumn`.

```typescript
const Line = defineEntity("line", {
  id: t.int().primary().generated(),
  order: t.manyToOne(() => Order, {
    relationColumn: [
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "orderNo" },
    ],
  }),
});
```

`em.getRelationMetadata(Line)` lists the columns in `joinColumns`. `joinColumn` holds the first of them.

## Existing Databases

- **Introspection:** `stingerloom introspect` writes a relation with a list for each composite foreign key that references the whole primary key of a generated table. Join columns that are also part of the primary key stay `@PrimaryColumn` declarations, as above. See [Introspection](./introspection.md#composite-foreign-keys).
- **Existing tables:** on PostgreSQL and MySQL / MariaDB, `synchronize` and `migrate:generate` add the constraint to a table that already exists. They also replace it when `onDelete` or `onUpdate` changes. SQLite cannot add a constraint to an existing table, so there `migrate:generate` recreates the table, and `synchronize` adds the columns without the constraint.

## Limits

- A composite foreign key that does not reference the target's whole primary key cannot be declared. `stingerloom introspect` keeps its columns as plain columns and reports the constraint it left out.
- `@UniqueIndex`, `@Index` and the conflict columns of an upsert name the columns, not the relation: `@UniqueIndex(["order_region", "order_no"])`.
- `onDelete: "SET NULL"` sets every column of the foreign key to NULL, shared columns included. A relation that shares a column with the primary key fails such a delete with a NOT NULL error.
