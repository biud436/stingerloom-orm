/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: reads match a foreign key over several columns on every column —
 * the JOIN of a to-one relation, the batched loads of collections, inverse
 * OneToOne relations, cursor pages and nested levels, and lazy relations.
 * Orders (kr, 1) and (kr, 2) share the first key column, so a read that
 * matched on that column alone would mix their rows up.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-reads.test.ts
 */
import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Column,
  Entity,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationColumn,
} from "../../../src";
import type { RelationColumnOption } from "../../../src";
import { clearMappingScanners } from "../helpers/scanners";

/** The option type does not offer a list yet. */
const columns = (list: RelationColumnOption[]) => list as unknown as RelationColumnOption;

const orderKey = (prefix: string) =>
  columns([
    { name: `${prefix}_region`, referencedColumn: "region" },
    { name: `${prefix}_no`, referencedColumn: "orderNo" },
  ]);

function makeEntities() {
  clearMappingScanners();

  @Entity({ name: "cfkr_order" })
  class Order {
    @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
    @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
    @Column({ type: "varchar", length: 20 }) title!: string;
    // Typed loosely: the decorator metadata would read the classes below
    // before they are declared.
    @OneToMany(() => Line, { mappedBy: "order" })
    lines?: any[];
    @OneToOne(() => Receipt, { inverseSide: "order" })
    receipt?: any;
  }

  @Entity({ name: "cfkr_line" })
  class Line {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) note!: string;
    @ManyToOne(() => Order, (o: Order) => o.lines)
    @RelationColumn(orderKey("order"))
    order?: Order | null;
  }

  @Entity({ name: "cfkr_receipt" })
  class Receipt {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) code!: string;
    @OneToOne(() => Order)
    @RelationColumn(orderKey("receipt"))
    order?: Order | null;
  }

  @Entity({ name: "cfkr_eager_line" })
  class EagerLine {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Order, () => undefined, { eager: true })
    @RelationColumn(orderKey("order"))
    order?: Order | null;
  }

  @Entity({ name: "cfkr_lazy_line" })
  class LazyLine {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Order, () => undefined, { lazy: true })
    @RelationColumn(orderKey("order"))
    order!: any;
  }

  return {
    entities: [Order, Line, Receipt, EagerLine, LazyLine],
    Order,
    Line,
    Receipt,
    EagerLine,
    LazyLine,
  };
}

describe("[Integration] SQLite: reads match every column of a foreign key over several columns", () => {
  let conn: TestConnectionResult;
  let E: ReturnType<typeof makeEntities>;

  const titleOf = (entity: any) => entity?.title ?? null;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      () => {
        E = makeEntities();
        return { entities: E.entities };
      },
    );
    await conn.em.query(
      `INSERT INTO "cfkr_order" ("region", "order_no", "title") VALUES ('kr', 1, 'kr1'), ('kr', 2, 'kr2'), ('us', 1, 'us1')`,
    );
    await conn.em.query(
      `INSERT INTO "cfkr_line" ("note", "order_region", "order_no") VALUES
         ('a', 'kr', 2), ('b', 'kr', 1), ('c', 'kr', 2), ('d', 'us', 1), ('e', NULL, NULL)`,
    );
    await conn.em.query(
      `INSERT INTO "cfkr_receipt" ("code", "receipt_region", "receipt_no") VALUES ('r-kr2', 'kr', 2), ('r-us1', 'us', 1)`,
    );
    for (const table of ["cfkr_eager_line", "cfkr_lazy_line"]) {
      await conn.em.query(`INSERT INTO "${table}" ("order_region", "order_no") VALUES ('kr', 2), ('kr', 1)`);
    }
  });

  afterAll(async () => {
    await conn.cleanup();
  });

  it("JOINs a ManyToOne on every column and keeps the columns on the row", async () => {
    const lines = await conn.em.find(E.Line, { relations: ["order"], orderBy: { note: "ASC" } } as any);
    expect(lines.map((line: any) => [line.note, titleOf(line.order)])).toEqual([
      ["a", "kr2"],
      ["b", "kr1"],
      ["c", "kr2"],
      ["d", "us1"],
      ["e", null],
    ]);
    expect(lines[0]).toMatchObject({ order_region: "kr", order_no: 2 });
  });

  it("JOINs an eager ManyToOne and an owning OneToOne on every column", async () => {
    const eager = await conn.em.find(E.EagerLine, { orderBy: { id: "ASC" } } as any);
    expect(eager.map((line: any) => titleOf(line.order))).toEqual(["kr2", "kr1"]);

    const receipts = await conn.em.find(E.Receipt, { relations: ["order"], orderBy: { code: "ASC" } } as any);
    expect(receipts.map((receipt: any) => titleOf(receipt.order))).toEqual(["kr2", "us1"]);
  });

  it("loads a OneToMany by every column, paged per parent too", async () => {
    const orders = await conn.em.find(E.Order, {
      relations: ["lines"],
      orderBy: { region: "ASC", orderNo: "ASC" },
    } as any);
    expect(orders.map((order: any) => [order.title, order.lines.map((line: any) => line.note).sort()])).toEqual([
      ["kr1", ["b"]],
      ["kr2", ["a", "c"]],
      ["us1", ["d"]],
    ]);

    const paged = await conn.em.find(E.Order, {
      relations: { lines: { take: 1, orderBy: { note: "DESC" } } },
      orderBy: { region: "ASC", orderNo: "ASC" },
    } as any);
    expect(paged.map((order: any) => order.lines.map((line: any) => line.note))).toEqual([["b"], ["c"], ["d"]]);
  });

  it("loads the inverse side of a OneToOne by every column", async () => {
    const orders = await conn.em.find(E.Order, {
      relations: ["receipt"],
      orderBy: { region: "ASC", orderNo: "ASC" },
    } as any);
    expect(orders.map((order: any) => order.receipt?.code ?? null)).toEqual([null, "r-kr2", "r-us1"]);
  });

  it("loads the ManyToOne of a cursor page and of a nested level by every column", async () => {
    const page = await conn.em.findWithCursor(E.Line, {
      orderBy: "id",
      direction: "ASC",
      take: 10,
      relations: ["order"],
    } as any);
    expect(page.data.map((line: any) => titleOf(line.order))).toEqual(["kr2", "kr1", "kr2", "us1", null]);

    const receipts = await conn.em.find(E.Receipt, {
      relations: ["order.lines"],
      orderBy: { code: "ASC" },
    } as any);
    expect(receipts.map((receipt: any) => receipt.order.lines.map((line: any) => line.note).sort())).toEqual([
      ["a", "c"],
      ["d"],
    ]);

    const orders = await conn.em.find(E.Order, {
      relations: ["lines.order"],
      where: { region: "kr" },
      orderBy: { orderNo: "ASC" },
    } as any);
    expect(
      orders.map((order: any) => order.lines.map((line: any) => titleOf(line.order))),
    ).toEqual([["kr1"], ["kr2", "kr2"]]);
  });

  it("loads a lazy ManyToOne by every column on access", async () => {
    const lazy = await conn.em.find(E.LazyLine, { orderBy: { id: "ASC" } } as any);
    expect(await Promise.all(lazy.map(async (line: any) => titleOf(await line.order)))).toEqual(["kr2", "kr1"]);
  });
});
