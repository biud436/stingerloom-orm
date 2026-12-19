/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * MySQL/MariaDB + PostgreSQL: a foreign key over several columns whose
 * columns are also part of the entity's primary key. An order item is keyed
 * by (store_id, order_no, line_no) and belongs to the order (store_id,
 * order_no), so store 1 and store 2 can both have an order 42 without their
 * items mixing. The key columns are declared once, as primary columns.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-in-primary-key.test.ts
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  RelationColumn,
} from "../../src";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["cfkpk_item", "cfkpk_order"];

describe.each(drivers)(
  "[Integration][$label] a foreign key over columns of the primary key",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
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
        @ManyToOne(() => StoreOrder, (order: StoreOrder) => order.items)
        @RelationColumn([
          { name: "store_id", referencedColumn: "storeId", nullable: false },
          { name: "order_no", referencedColumn: "orderNo", nullable: false },
        ])
        order?: StoreOrder;
      }

      return { StoreOrder, OrderItem };
    }
    let E: ReturnType<typeof defineEntities>;

    async function dropAll(): Promise<void> {
      for (const table of TABLES) await dropTestTable(table);
    }

    beforeAll(async () => {
      const cleanup = await createTestConnection(
        { ...options, synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
      await dropAll();
      await cleanup.cleanup();

      conn = await createTestConnection(
        { ...options, synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          E = defineEntities();
          return { entities: Object.values(E) };
        },
      );
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn?.cleanup();
    }, 60000);

    beforeEach(async () => {
      await rawQuery(`DELETE FROM ${q("cfkpk_item")}`);
      await rawQuery(`DELETE FROM ${q("cfkpk_order")}`);
      await rawQuery(
        `INSERT INTO ${q("cfkpk_order")} (${q("store_id")}, ${q("order_no")}, ${q("title")}) VALUES (1, 42, 'seoul'), (2, 42, 'busan')`,
      );
    });

    const items = async () =>
      ((await rawQuery(
        `SELECT ${q("store_id")}, ${q("order_no")}, ${q("line_no")}, ${q("sku")} FROM ${q("cfkpk_item")} ORDER BY ${q("store_id")}, ${q("line_no")}`,
      )) as any[]).map((r) => [Number(r.store_id), Number(r.order_no), Number(r.line_no), r.sku]);
    const item = (data: Record<string, unknown>) => Object.assign(new E.OrderItem(), data);

    it("declares each key column once and refuses an item of an order that does not exist", async () => {
      const columns = (await rawQuery(
        type === "mysql"
          ? `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cfkpk_item' ORDER BY ORDINAL_POSITION`
          : `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cfkpk_item' ORDER BY ordinal_position`,
      )) as any[];
      expect(columns.map((c) => c.name)).toEqual(["store_id", "order_no", "line_no", "sku"]);

      await expect(
        conn.em.save(E.OrderItem, item({ storeId: 3, orderNo: 42, lineNo: 1, sku: "x" })),
      ).rejects.toThrow();
      expect(await items()).toEqual([]);
    });

    it("writes the key from the primary key properties or from the related order", async () => {
      await conn.em.save(E.OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 1, sku: "a" }));
      await conn.em.save(E.OrderItem, item({ lineNo: 1, sku: "b", order: { storeId: 2, orderNo: 42 } }));

      expect(await items()).toEqual([
        [1, 42, 1, "a"],
        [2, 42, 1, "b"],
      ]);
    });

    it("reads each item's order and each order's items by both columns", async () => {
      await conn.em.save(E.OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 1, sku: "a" }));
      await conn.em.save(E.OrderItem, item({ storeId: 2, orderNo: 42, lineNo: 1, sku: "b" }));
      await conn.em.save(E.OrderItem, item({ storeId: 1, orderNo: 42, lineNo: 2, sku: "c" }));

      const found = await conn.em.find(E.OrderItem, {
        relations: ["order"],
        orderBy: { storeId: "ASC", lineNo: "ASC" },
      } as any);
      expect(found.map((i: any) => [i.sku, i.order?.title])).toEqual([
        ["a", "seoul"],
        ["c", "seoul"],
        ["b", "busan"],
      ]);

      const orders = await conn.em.find(E.StoreOrder, {
        relations: ["items"],
        orderBy: { storeId: "ASC" },
      } as any);
      expect(orders.map((o: any) => [o.title, o.items.map((i: any) => i.sku).sort()])).toEqual([
        ["seoul", ["a", "c"]],
        ["busan", ["b"]],
      ]);
    });

    it("fills the key columns of the items a cascade inserts from their order", async () => {
      const order = Object.assign(new E.StoreOrder(), {
        storeId: 2,
        orderNo: 7,
        title: "new",
        items: [item({ lineNo: 1, sku: "x" }), item({ lineNo: 2, sku: "y" })],
      });
      await conn.em.save(E.StoreOrder, order);

      expect(await items()).toEqual([
        [2, 7, 1, "x"],
        [2, 7, 2, "y"],
      ]);
    });
  },
);
