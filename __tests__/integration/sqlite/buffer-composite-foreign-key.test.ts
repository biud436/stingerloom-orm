/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WriteBuffer writes, cascades and lazily loads a foreign key over several
 * columns by every column (SQLite :memory:).
 *
 * Orders (kr, 1) and (kr, 2) share the first key column, so a buffer that
 * matched on that column alone would delete or load the other order's
 * lines. The buffer also wrote such a key as one value: the parent's key
 * object under a `${relation}Id` property no column holds.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationColumn,
} from "../../../src";
import type { RelationColumnOption } from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { EntityManager } from "../../../src/core/EntityManager";
import { InvalidQueryError } from "../../../src/errors/InvalidQueryError";

/** The option type does not offer a list yet. */
const orderKey = (prefix: string) =>
  [
    { name: `${prefix}_region`, referencedColumn: "region" },
    { name: `${prefix}_no`, referencedColumn: "orderNo" },
  ] as unknown as RelationColumnOption;

@Entity({ name: "bcfk_order" })
class Order {
  @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
  @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
  @Column({ type: "varchar", length: 20 }) title!: string;
  // Typed loosely: the decorator metadata would read the class below
  // before it is declared.
  @OneToMany(() => Line, { mappedBy: "order", cascade: true } as any)
  lines!: any[];
}

@Entity({ name: "bcfk_line" })
class Line {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) note!: string;
  @ManyToOne(() => Order, (o: Order) => o.lines)
  @RelationColumn(orderKey("order"))
  order!: Order | null;
}

@Entity({ name: "bcfk_receipt" })
class Receipt {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) code!: string;
  @OneToOne(() => Order)
  @RelationColumn(orderKey("receipt"))
  order!: Order | null;
}

describe.each([
  ["row by row", {}],
  ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
] as const)("[Integration] SQLite: WriteBuffer foreign key over several columns (%s)", (_label, options) => {
  let em: EntityManager;

  beforeEach(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      entities: [Order, Line, Receipt],
      synchronize: true,
      logging: false,
      plugins: [bufferPlugin(options)],
    } as any);
    await em.query(`INSERT INTO "bcfk_order" ("region", "order_no", "title") VALUES ('kr', 1, 'kr1'), ('kr', 2, 'kr2')`);
  });

  afterEach(async () => {
    await em.propagateShutdown({ closeConnections: true } as any);
  });

  const buffer = (): WriteBuffer => (em as any).buffer();
  const lines = () =>
    em.query(`SELECT "note", "order_region", "order_no" FROM "bcfk_line" ORDER BY "note"`) as Promise<any[]>;
  const line = (data: Record<string, unknown>) => Object.assign(new Line(), data);
  const insertLines = () =>
    em.query(
      `INSERT INTO "bcfk_line" ("note", "order_region", "order_no") VALUES ('a', 'kr', 1), ('b', 'kr', 2), ('c', 'kr', 2)`,
    );

  it("writes every column from a related instance, and rewrites them when it changes", async () => {
    const buf = buffer();
    const kr1 = await buf.findOne(Order, { where: { region: "kr", orderNo: 1 } } as any);
    buf.persist(line({ note: "a", order: kr1 }));
    buf.persist(line({ note: "b", order: { region: "kr", orderNo: 2 } }));
    await buf.flush();
    expect(await lines()).toEqual([
      { note: "a", order_region: "kr", order_no: 1 },
      { note: "b", order_region: "kr", order_no: 2 },
    ]);

    const tracked = await buf.findOne(Line, { where: { note: "a" } } as any);
    tracked!.order = { region: "kr", orderNo: 2 } as Order;
    await buf.flush();
    expect((await lines())[0]).toEqual({ note: "a", order_region: "kr", order_no: 2 });

    buf.persist(Object.assign(new Receipt(), { code: "r", order: kr1 }));
    await buf.flush();
    expect(await em.query(`SELECT "receipt_region", "receipt_no" FROM "bcfk_receipt"`)).toEqual([
      { receipt_region: "kr", receipt_no: 1 },
    ]);
  });

  it("refuses a bare value for a key over several columns", async () => {
    const buf = buffer();
    buf.persist(line({ note: "a", order: 1 }));
    await expect(buf.flush()).rejects.toThrow(InvalidQueryError);
    expect(await lines()).toEqual([]);
  });

  it("gives cascaded and added children every column of the parent's key", async () => {
    const buf = buffer();
    buf.persist(
      Object.assign(new Order(), { region: "us", orderNo: 1, title: "us1", lines: [line({ note: "a" })] }),
    );
    await buf.flush();

    const kr2 = await buf.findOne(Order, { where: { region: "kr", orderNo: 2 }, relations: ["lines"] } as any);
    kr2!.lines.push(line({ note: "b" }));
    await buf.flush();

    expect(await lines()).toEqual([
      { note: "a", order_region: "us", order_no: 1 },
      { note: "b", order_region: "kr", order_no: 2 },
    ]);
  });

  it("cascades a delete to the children of that order only, and evicts them", async () => {
    await insertLines();
    const buf = buffer();
    const kr1 = await buf.findOne(Order, { where: { region: "kr", orderNo: 1 } } as any);
    const [child] = await buf.find(Line, { where: { note: "a" } } as any);
    buf.remove(kr1!);
    await buf.flush();

    expect(await lines()).toEqual([
      { note: "b", order_region: "kr", order_no: 2 },
      { note: "c", order_region: "kr", order_no: 2 },
    ]);
    expect(await buf.findOne(Line, { where: { id: child.id } } as any)).toBeNull();
  });

  it("lazily loads the related order and the lines of an order by every column", async () => {
    await insertLines();
    const buf = buffer();
    const b = await buf.findOne(Line, { where: { note: "b" } } as any);
    expect((await (b as any).order).title).toBe("kr2");

    const kr1 = await buf.findOne(Order, { where: { region: "kr", orderNo: 1 } } as any);
    expect((await (kr1 as any).lines).map((l: Line) => l.note)).toEqual(["a"]);
  });
});
