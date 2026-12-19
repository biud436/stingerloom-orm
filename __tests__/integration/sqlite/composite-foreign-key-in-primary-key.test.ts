/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: a foreign key over several columns whose columns are also part of
 * the entity's primary key. An order item is keyed by (store_id, order_no,
 * line_no) and belongs to the order (store_id, order_no), so store 1 and
 * store 2 can both have an order 42 without their items mixing. The key
 * columns are declared once, as primary columns, and the relation holds them.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-in-primary-key.test.ts
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  RelationColumn,
} from "../../../src";
import { EntityManager } from "../../../src/core/EntityManager";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";

@Entity({ name: "cfkpk_order" })
class StoreOrder {
  @PrimaryColumn({ type: "int", name: "store_id" }) storeId!: number;
  @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
  @Column({ type: "varchar", length: 20 }) title!: string;
  // Typed loosely: the decorator metadata would read OrderItem before it is declared.
  @OneToMany(() => OrderItem, { mappedBy: "order", cascade: true })
  items?: any[];
}

@Entity({ name: "cfkpk_item" })
class OrderItem {
  @PrimaryColumn({ type: "int", name: "store_id" }) storeId!: number;
  @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
  @PrimaryColumn({ type: "int", name: "line_no" }) lineNo!: number;
  @Column({ type: "varchar", length: 20 }) sku!: string;
  @ManyToOne(() => StoreOrder, (order) => order.items)
  @RelationColumn([
    { name: "store_id", referencedColumn: "storeId", nullable: false },
    { name: "order_no", referencedColumn: "orderNo", nullable: false },
  ])
  order?: StoreOrder;
}

describe("[Integration] SQLite: a foreign key over columns of the primary key", () => {
  let em: EntityManager;

  beforeEach(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      entities: [StoreOrder, OrderItem],
      synchronize: true,
      logging: false,
      plugins: [bufferPlugin()],
    } as any);
    await em.query(
      `INSERT INTO "cfkpk_order" ("store_id", "order_no", "title") VALUES (1, 42, 'seoul'), (2, 42, 'busan')`,
    );
  });

  afterEach(async () => {
    await em.propagateShutdown({ closeConnections: true } as any);
  });

  const items = () =>
    em.query(
      `SELECT "store_id", "order_no", "line_no", "sku" FROM "cfkpk_item" ORDER BY "store_id", "line_no"`,
    ) as Promise<any[]>;
  const item = (data: Record<string, unknown>) => Object.assign(new OrderItem(), data);

  it("declares each key column once, under one primary key and one foreign key", async () => {
    const [{ sql }] = (await em.query(
      `SELECT "sql" FROM sqlite_master WHERE "name" = 'cfkpk_item'`,
    )) as any[];
    expect(sql).toContain('PRIMARY KEY ("store_id", "order_no", "line_no")');
    expect(sql).toContain('FOREIGN KEY ("store_id", "order_no") REFERENCES "cfkpk_order" ("store_id", "order_no")');
    const columns = (await em.query(`SELECT "name" FROM pragma_table_info('cfkpk_item')`)) as any[];
    expect(columns.map((c) => c.name)).toEqual(["store_id", "order_no", "line_no", "sku"]);
  });

  it("writes the key from the primary key properties or from the related order", async () => {
    await em.save(OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 1, sku: "a" }));
    await em.save(OrderItem, item({ lineNo: 1, sku: "b", order: { storeId: 2, orderNo: 42 } }));

    expect(await items()).toEqual([
      { store_id: 1, order_no: 42, line_no: 1, sku: "a" },
      { store_id: 2, order_no: 42, line_no: 1, sku: "b" },
    ]);
    await expect(
      em.save(OrderItem, item({ storeId: 3, orderNo: 42, lineNo: 1, sku: "x" })),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it("reads each item's order and each order's items by both columns", async () => {
    await em.save(OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 1, sku: "a" }));
    await em.save(OrderItem, item({ storeId: 2, orderNo: 42, lineNo: 1, sku: "b" }));
    await em.save(OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 2, sku: "c" }));

    const found = await em.find(OrderItem, {
      relations: ["order"],
      orderBy: { storeId: "ASC", lineNo: "ASC" },
    } as any);
    expect(found.map((i) => [i.sku, i.order?.title])).toEqual([
      ["a", "seoul"],
      ["c", "seoul"],
      ["b", "busan"],
    ]);

    const orders = await em.find(StoreOrder, {
      relations: ["items"],
      orderBy: { storeId: "ASC" },
    } as any);
    expect(orders.map((o) => [o.title, o.items!.map((i: OrderItem) => i.sku).sort()])).toEqual([
      ["seoul", ["a", "c"]],
      ["busan", ["b"]],
    ]);
  });

  it("fills the key columns of the items a cascade inserts from their order", async () => {
    const order = Object.assign(new StoreOrder(), {
      storeId: 2,
      orderNo: 7,
      title: "new",
      items: [item({ lineNo: 1, sku: "x" }), item({ lineNo: 2, sku: "y" })],
    });
    await em.save(StoreOrder, order);

    expect(await items()).toEqual([
      { store_id: 2, order_no: 7, line_no: 1, sku: "x" },
      { store_id: 2, order_no: 7, line_no: 2, sku: "y" },
    ]);
  });

  it("writes and tracks an item the write buffer persists through its order", async () => {
    const buf = (em as any).buffer();
    const busan = await buf.findOne(StoreOrder, { where: { storeId: 2, orderNo: 42 } });
    buf.persist(item({ lineNo: 3, sku: "z", order: busan }));
    await buf.flush();
    expect(await items()).toEqual([{ store_id: 2, order_no: 42, line_no: 3, sku: "z" }]);

    const tracked = await buf.findOne(OrderItem, { where: { storeId: 2, orderNo: 42, lineNo: 3 } });
    tracked.sku = "z2";
    await buf.flush();
    expect((await items())[0].sku).toBe("z2");
    expect(await buf.findOne(OrderItem, { where: { storeId: 2, orderNo: 42, lineNo: 3 } })).toBe(tracked);
  });
});
