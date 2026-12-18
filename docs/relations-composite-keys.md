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

The constraint spans every column, in the order the list gives them.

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

To set the key through the relation, give it the related entity, or an object with its key properties. `null` clears every column.

```typescript
await em.save(Line, { order: { region: "kr", orderNo: 2 } });
await em.save(Line, { id: 1, order: null });
```

A bare value such as `order: 2` cannot stand for a key over several columns. A related object that gives only some of the key properties cannot either. Both are rejected with an `InvalidQueryError`.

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

## Limits

- `stingerloom introspect` does not write such a relation yet. It keeps the columns as plain columns and reports the constraint it left out.
- `@UniqueIndex`, `@Index` and the conflict columns of an upsert name the columns, not the relation: `@UniqueIndex(["order_region", "order_no"])`.
