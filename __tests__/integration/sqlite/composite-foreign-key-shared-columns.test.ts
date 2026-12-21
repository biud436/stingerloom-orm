/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: a foreign key over several columns that shares a column with the
 * row's primary key or with another relation's key.
 *
 * A category tree keyed by (tenant_id, id) points at its parent through
 * (tenant_id, parent_id), so tenant_id belongs to the primary key and to the
 * parent's key. A line points at an order and a product of its tenant, so
 * tenant_id belongs to both keys. Clearing one relation leaves the shared
 * column alone, and a related entity that gives the shared column another
 * value is refused instead of moving the row or retargeting the other
 * relation.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-shared-columns.test.ts
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { EntityManager } from "../../../src/core/EntityManager";
import { InvalidQueryError } from "../../../src/errors/InvalidQueryError";
import { clearMappingScanners } from "../helpers/scanners";

function makeEntities() {
  clearMappingScanners();

  @Entity({ name: "cfksc_category" })
  class Category {
    @PrimaryColumn({ type: "int", name: "tenant_id" }) tenantId!: number;
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "varchar", length: 20, nullable: true }) name?: string;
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

  // tenant_id is a column of its own here, and a column of both keys.
  @Entity({ name: "cfksc_line" })
  class Line {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int", name: "tenant_id" }) tenantId!: number;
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

  // Every column of the order's key is a column of the item's primary key.
  @Entity({ name: "cfksc_item" })
  class Item {
    @PrimaryColumn({ type: "int", name: "tenant_id" }) tenantId!: number;
    @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
    @PrimaryColumn({ type: "int", name: "line_no" }) lineNo!: number;
    @Column({ type: "varchar", length: 20, nullable: true }) note?: string;
    @ManyToOne(() => Order, () => undefined)
    @RelationColumn([
      { name: "tenant_id", referencedColumn: "tenantId", nullable: false },
      { name: "order_no", referencedColumn: "orderNo", nullable: false },
    ])
    order?: Order | null;
  }

  return { entities: [Category, Order, Product, Line, Item], Category, Order, Product, Line, Item };
}

describe("[Integration] SQLite: a foreign key over several columns that shares a column", () => {
  let em: EntityManager;
  let E: ReturnType<typeof makeEntities>;

  const categories = () =>
    em.query(`SELECT "tenant_id", "id", "parent_id" FROM "cfksc_category" ORDER BY "tenant_id", "id"`) as Promise<any[]>;
  const lines = () =>
    em.query(`SELECT "id", "tenant_id", "order_no", "product_no" FROM "cfksc_line" ORDER BY "id"`) as Promise<any[]>;
  const buffer = (): WriteBuffer => (em as any).buffer();

  beforeEach(async () => {
    E = makeEntities();
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      entities: E.entities,
      synchronize: { mode: true, continueOnError: false },
      logging: false,
      plugins: [bufferPlugin()],
    } as any);
    await em.query(
      `INSERT INTO "cfksc_category" ("tenant_id", "id", "parent_id") VALUES (1, 10, NULL), (1, 11, 10), (2, 20, NULL)`,
    );
    await em.query(`INSERT INTO "cfksc_order" ("tenant_id", "order_no") VALUES (1, 1), (1, 2), (2, 1)`);
    await em.query(`INSERT INTO "cfksc_product" ("tenant_id", "product_no") VALUES (1, 7), (2, 7)`);
  });

  afterEach(async () => {
    await em.propagateShutdown({ closeConnections: true } as any);
  });

  describe("a column of the primary key", () => {
    it("inserts a root with a null parent, keeping its tenant", async () => {
      await em.save(E.Category, { tenantId: 1, id: 1, parent: null });
      expect((await categories())[0]).toEqual({ tenant_id: 1, id: 1, parent_id: null });
    });

    it("detaches a child on update without touching its primary key", async () => {
      await em.save(E.Category, { tenantId: 1, id: 11, parent: null });
      expect(await categories()).toContainEqual({ tenant_id: 1, id: 11, parent_id: null });
    });

    it("saves a root read with its relations, whose parent reads as null", async () => {
      const root = await em.findOne(E.Category, { where: { tenantId: 1, id: 10 }, relations: ["parent"] } as any);
      expect(root!.parent).toBeNull();
      await em.save(E.Category, { ...root!, name: "root" });
      expect(await categories()).toContainEqual({ tenant_id: 1, id: 10, parent_id: null });
    });

    it("refuses a parent of another tenant on insert and on update, and writes nothing", async () => {
      const before = await categories();
      await expect(
        em.save(E.Category, { tenantId: 1, id: 12, parent: { tenantId: 2, id: 20 } as any }),
      ).rejects.toThrow(/Relation "parent" gives the column "tenant_id" a value other than the primary key property "tenantId"/);
      await expect(
        em.save(E.Category, { tenantId: 1, id: 11, parent: { tenantId: 2, id: 20 } as any }),
      ).rejects.toThrow(InvalidQueryError);
      expect(await categories()).toEqual(before);
    });

    it("fills a new child's tenant from its parent in a cascade, and refuses a child of another tenant", async () => {
      await em.save(E.Category, { tenantId: 2, id: 20, children: [{ id: 21 } as any] });
      expect(await categories()).toContainEqual({ tenant_id: 2, id: 21, parent_id: 20 });

      const before = await categories();
      await expect(
        em.save(E.Category, { tenantId: 2, id: 20, children: [{ tenantId: 1, id: 11 } as any] }),
      ).rejects.toThrow(InvalidQueryError);
      expect(await categories()).toEqual(before);
    });

    it("changes no column of a relation whose columns all belong to the primary key on null", async () => {
      await em.save(E.Item, { tenantId: 1, orderNo: 2, lineNo: 1, order: null });
      await em.save(E.Item, { tenantId: 1, orderNo: 2, lineNo: 1, note: "kept", order: null });
      expect(await em.query(`SELECT "tenant_id", "order_no", "line_no", "note" FROM "cfksc_item"`)).toEqual([
        { tenant_id: 1, order_no: 2, line_no: 1, note: "kept" },
      ]);
    });

    it("loads each category's parent and children by both columns", async () => {
      const rows = await em.find(E.Category, { relations: ["parent", "children"], orderBy: { tenantId: "ASC", id: "ASC" } } as any);
      expect(rows.map((c: any) => [c.tenantId, c.id, c.parent?.id ?? null, (c.children ?? []).map((k: any) => k.id)])).toEqual([
        [1, 10, null, [11]],
        [1, 11, 10, []],
        [2, 20, null, []],
      ]);
    });
  });

  describe("a column of two relations", () => {
    beforeEach(async () => {
      await em.save(E.Line, { tenantId: 1, order: { tenantId: 1, orderNo: 2 } as any, product: { tenantId: 1, productNo: 7 } as any });
    });

    it("clears one relation and keeps the column the other one holds", async () => {
      await em.save(E.Line, { id: 1, order: null });
      expect(await lines()).toEqual([{ id: 1, tenant_id: 1, order_no: null, product_no: 7 }]);
    });

    it("refuses related entities of different tenants", async () => {
      await expect(
        em.save(E.Line, { tenantId: 1, order: { tenantId: 1, orderNo: 1 } as any, product: { tenantId: 2, productNo: 7 } as any }),
      ).rejects.toThrow(/Relations "order" and "product" both hold the column "tenant_id"/);
      await expect(
        em.insertMany(E.Line, [{ tenantId: 2, order: { tenantId: 2, orderNo: 1 } as any, product: { tenantId: 1, productNo: 7 } as any }]),
      ).rejects.toThrow(InvalidQueryError);
      await expect(
        em.saveMany(E.Line, [
          { id: 1, order: { tenantId: 2, orderNo: 1 } as any, product: { tenantId: 1, productNo: 7 } as any },
          { tenantId: 1, order: { tenantId: 1, orderNo: 1 } as any },
        ]),
      ).rejects.toThrow(InvalidQueryError);
      expect(await lines()).toHaveLength(1);
    });
  });

  describe("the write buffer", () => {
    it("persists a root with a null parent and detaches a tracked child", async () => {
      const buf = buffer();
      buf.persist(Object.assign(new E.Category(), { tenantId: 1, id: 30, parent: null }));
      const child = await buf.findOne(E.Category, { where: { tenantId: 1, id: 11 } } as any);
      child!.parent = null;
      await buf.flush();
      expect(await categories()).toEqual(
        expect.arrayContaining([
          { tenant_id: 1, id: 30, parent_id: null },
          { tenant_id: 1, id: 11, parent_id: null },
        ]),
      );
    });

    it("refuses a parent of another tenant, and a child moved into another tenant's collection", async () => {
      const before = await categories();
      const buf = buffer();
      const child = await buf.findOne(E.Category, { where: { tenantId: 1, id: 11 } } as any);
      child!.parent = { tenantId: 2, id: 20 } as any;
      await expect(buf.flush()).rejects.toThrow(InvalidQueryError);

      const moving = buffer();
      const parent = await moving.findOne(E.Category, { where: { tenantId: 2, id: 20 }, relations: ["children"] } as any);
      const other = await moving.findOne(E.Category, { where: { tenantId: 1, id: 11 } } as any);
      parent!.children!.push(other!);
      await expect(moving.flush()).rejects.toThrow(InvalidQueryError);
      expect(await categories()).toEqual(before);
    });
  });
});
