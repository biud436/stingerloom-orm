/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A foreign key over several columns that shares a column with the row's
 * primary key or with another relation's key (MySQL/MariaDB + PostgreSQL).
 *
 * A category tree keyed by (tenant_id, id) points at its parent through
 * (tenant_id, parent_id). A line points at an order and a product of its
 * tenant, and no `@Column` declares the tenant_id both keys hold, so every
 * INSERT must name that column once: both databases refuse a column named
 * twice, which SQLite accepts.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-shared-columns.test.ts
 */
import "reflect-metadata";
import {
  Entity,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  RelationColumn,
} from "../../src";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../src/core/plugin/buffer/WriteBuffer";
import { InvalidQueryError } from "../../src/errors/InvalidQueryError";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["cfksc_line", "cfksc_category", "cfksc_order", "cfksc_product"];

describe.each(drivers)(
  "[Integration][$label] a foreign key over several columns that shares a column",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
      @Entity({ name: "cfksc_category" })
      class Category {
        @PrimaryColumn({ type: "int", name: "tenant_id" }) tenantId!: number;
        @PrimaryColumn({ type: "int" }) id!: number;
        @ManyToOne(() => Category, (c: Category) => c.children)
        @RelationColumn([
          { name: "tenant_id", referencedColumn: "tenantId" },
          { name: "parent_id", referencedColumn: "id" },
        ])
        parent?: Category | null;
        @OneToMany(() => Category, { mappedBy: "parent", cascade: true })
        children?: Category[];
      }

      @Entity({ name: "cfksc_order" })
      class Order {
        @PrimaryColumn({ type: "int", name: "tenant_id" }) tenantId!: number;
        @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
      }

      @Entity({ name: "cfksc_product" })
      class Product {
        @PrimaryColumn({ type: "int", name: "tenant_id" }) tenantId!: number;
        @PrimaryColumn({ type: "int", name: "product_no" }) productNo!: number;
      }

      @Entity({ name: "cfksc_line" })
      class Line {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Order, () => undefined)
        @RelationColumn([
          { name: "tenant_id", referencedColumn: "tenantId" },
          { name: "order_no", referencedColumn: "orderNo" },
        ])
        order?: Order | null;
        @ManyToOne(() => Product, () => undefined)
        @RelationColumn([
          { name: "tenant_id", referencedColumn: "tenantId" },
          { name: "product_no", referencedColumn: "productNo" },
        ])
        product?: Product | null;
      }

      return { Category, Order, Product, Line };
    }
    let E: ReturnType<typeof defineEntities>;

    const rows = async (sql: string): Promise<any[]> => {
      const result = await rawQuery(sql);
      const list: any[] = Array.isArray(result) ? result : result.rows;
      return list.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : Number(v)])));
    };
    const categories = () =>
      rows(`SELECT ${q("tenant_id")}, ${q("id")}, ${q("parent_id")} FROM ${q("cfksc_category")} ORDER BY ${q("tenant_id")}, ${q("id")}`);
    const lines = () =>
      rows(`SELECT ${q("id")}, ${q("tenant_id")}, ${q("order_no")}, ${q("product_no")} FROM ${q("cfksc_line")} ORDER BY ${q("id")}`);
    const buffer = (): WriteBuffer => (conn.em as any).buffer();
    const kr = (tenantId: number, no: number) => ({ order: { tenantId, orderNo: no } as any, product: { tenantId, productNo: 7 } as any });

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
        {
          ...options,
          synchronize: { mode: true, continueOnError: false },
          logging: false,
          plugins: [bufferPlugin({ batchInsert: true, batchUpdate: true })],
        } as any,
        () => {
          E = defineEntities();
          return { entities: Object.values(E) };
        },
      );
      await rawQuery(`INSERT INTO ${q("cfksc_order")} (${q("tenant_id")}, ${q("order_no")}) VALUES (1, 1), (1, 2), (2, 1)`);
      await rawQuery(`INSERT INTO ${q("cfksc_product")} (${q("tenant_id")}, ${q("product_no")}) VALUES (1, 7), (2, 7)`);
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    beforeEach(async () => {
      await rawQuery(`DELETE FROM ${q("cfksc_line")}`);
      await rawQuery(`UPDATE ${q("cfksc_category")} SET ${q("parent_id")} = NULL`);
      await rawQuery(`DELETE FROM ${q("cfksc_category")}`);
      await rawQuery(
        `INSERT INTO ${q("cfksc_category")} (${q("tenant_id")}, ${q("id")}, ${q("parent_id")}) VALUES (1, 10, NULL), (2, 20, NULL)`,
      );
      await rawQuery(`INSERT INTO ${q("cfksc_category")} (${q("tenant_id")}, ${q("id")}, ${q("parent_id")}) VALUES (1, 11, 10)`);
    });

    it("keeps the tenant of a root saved with a null parent and of a detached child", async () => {
      await conn.em.save(E.Category, { tenantId: 1, id: 1, parent: null });
      await conn.em.save(E.Category, { tenantId: 1, id: 11, parent: null });
      expect(await categories()).toEqual([
        { tenant_id: 1, id: 1, parent_id: null },
        { tenant_id: 1, id: 10, parent_id: null },
        { tenant_id: 1, id: 11, parent_id: null },
        { tenant_id: 2, id: 20, parent_id: null },
      ]);
    });

    it("refuses a parent of another tenant, from the row and from a cascade, and writes nothing", async () => {
      const before = await categories();
      await expect(
        conn.em.save(E.Category, { tenantId: 1, id: 11, parent: { tenantId: 2, id: 20 } as any }),
      ).rejects.toThrow(InvalidQueryError);
      await expect(
        conn.em.save(E.Category, { tenantId: 2, id: 20, children: [{ tenantId: 1, id: 11 } as any] }),
      ).rejects.toThrow(InvalidQueryError);
      expect(await categories()).toEqual(before);
    });

    it("names a column two relations hold once in save(), insertMany() and batchUpsert()", async () => {
      const line = await conn.em.save(E.Line, kr(1, 2));
      await conn.em.save(E.Line, { id: (line as any).id, ...kr(1, 1) });
      await conn.em.insertMany(E.Line, [kr(2, 1)]);
      await conn.em.batchUpsert(E.Line, [{ id: 100, ...kr(1, 2) }]);
      expect(await lines()).toEqual([
        { id: (line as any).id, tenant_id: 1, order_no: 1, product_no: 7 },
        { id: expect.any(Number), tenant_id: 2, order_no: 1, product_no: 7 },
        { id: 100, tenant_id: 1, order_no: 2, product_no: 7 },
      ]);

      await conn.em.save(E.Line, { id: 100, order: null });
      expect((await lines())[2]).toEqual({ id: 100, tenant_id: 1, order_no: null, product_no: 7 });
    });

    it("refuses related entities of different tenants", async () => {
      await expect(
        conn.em.save(E.Line, { order: { tenantId: 1, orderNo: 1 } as any, product: { tenantId: 2, productNo: 7 } as any }),
      ).rejects.toThrow(/Relations "order" and "product" both hold the column "tenant_id"/);
      expect(await lines()).toEqual([]);
    });

    it("writes the buffer's batched rows with the column once, and detaches a child", async () => {
      const buf = buffer();
      buf.persist(Object.assign(new E.Line(), kr(1, 1)));
      buf.persist(Object.assign(new E.Line(), kr(1, 2)));
      const child = await buf.findOne(E.Category, { where: { tenantId: 1, id: 11 } } as any);
      child!.parent = null;
      await buf.flush();
      expect((await lines()).map(({ tenant_id, order_no, product_no }) => [tenant_id, order_no, product_no])).toEqual([
        [1, 1, 7],
        [1, 2, 7],
      ]);
      expect(await categories()).toContainEqual({ tenant_id: 1, id: 11, parent_id: null });
    });
  },
);
