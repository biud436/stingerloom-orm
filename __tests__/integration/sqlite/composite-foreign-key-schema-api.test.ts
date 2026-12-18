/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: a foreign key over several columns declared without decorators —
 * the `relationColumn` list of `defineEntity` (`t.manyToOne`) and of
 * `EntitySchema` — writes and reads every column, as `@RelationColumn([...])`
 * does. `getRelationMetadata()` lists every join column of such a key.
 */
import "reflect-metadata";
import { defineEntity, t } from "../../../src/schema";
import { EntitySchema } from "../../../src";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";
import type { EntityManager } from "../../../src/core/EntityManager";

const BuiltOrder = defineEntity("cfka_built_order", {
  region: t.varchar(8).primary(),
  orderNo: t.int().primary().name("order_no"),
  title: t.varchar(20),
});

const BuiltLine = defineEntity("cfka_built_line", {
  id: t.int().primary().generated(),
  note: t.varchar(20),
  order: t.manyToOne(() => BuiltOrder, {
    relationColumn: [
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "orderNo" },
    ],
  }),
});

class SchemaOrder {
  region!: string;
  orderNo!: number;
  title!: string;
}

class SchemaLine {
  id!: number;
  note!: string;
  order!: SchemaOrder | null;
}

new EntitySchema<SchemaOrder>({
  target: SchemaOrder,
  tableName: "cfka_schema_order",
  columns: {
    region: { type: "varchar", length: 8, primary: true },
    orderNo: { type: "int", primary: true, name: "order_no" },
    title: { type: "varchar", length: 20 },
  },
});

new EntitySchema<SchemaLine>({
  target: SchemaLine,
  tableName: "cfka_schema_line",
  columns: {
    id: { type: "int", primary: true, autoIncrement: true },
    note: { type: "varchar", length: 20 },
  },
  relations: {
    order: {
      kind: "manyToOne",
      target: () => SchemaOrder,
      relationColumn: [
        { name: "order_region", referencedColumn: "region" },
        { name: "order_no", referencedColumn: "orderNo" },
      ],
    },
  },
});

describe("[Integration] SQLite: a foreign key over several columns without decorators", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [BuiltOrder, BuiltLine, SchemaOrder, SchemaLine] });
  });

  afterAll(async () => {
    await em.propagateShutdown();
  });

  it.each([
    ["defineEntity", () => [BuiltOrder, BuiltLine, "cfka_built_line"] as const],
    ["EntitySchema", () => [SchemaOrder, SchemaLine, "cfka_schema_line"] as const],
  ])("writes and reads every column through %s", async (_label, entities) => {
    const [Order, Line, lineTable] = entities();
    await em.save(Order as any, { region: "kr", orderNo: 1, title: "kr1" });
    await em.save(Order as any, { region: "kr", orderNo: 2, title: "kr2" });
    await em.save(Line as any, { note: "a", order: { region: "kr", orderNo: 2 } });

    expect(await em.query(`SELECT "order_region", "order_no" FROM "${lineTable}"`)).toEqual([
      { order_region: "kr", order_no: 2 },
    ]);
    const [line] = (await em.find(Line as any, { relations: ["order"] } as any)) as any[];
    expect(line.order.title).toBe("kr2");
  });

  it("lists every join column in the relation metadata", () => {
    const [order] = em.getRelationMetadata(BuiltLine);
    expect(order).toMatchObject({
      type: "ManyToOne",
      propertyKey: "order",
      joinColumn: "order_region",
      joinColumns: ["order_region", "order_no"],
    });
  });
});
