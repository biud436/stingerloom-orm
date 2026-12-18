/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Relation filters, relation counts, the relation joins and subqueries of
 * SelectQueryBuilder and the sources of JOINED and TABLE_PER_CLASS
 * hierarchies match a foreign key over several columns on every column
 * (MySQL/MariaDB + PostgreSQL). Orders (kr, 1) and (kr, 2) share the first
 * key column, so a query that correlated on that column alone would mix
 * their rows up.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-read-filters.test.ts
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationColumn,
} from "../../src";
import type { RelationColumnOption } from "../../src";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** The option type does not offer a list yet. */
const orderKey = (prefix: string) =>
  [
    { name: `${prefix}_region`, referencedColumn: "region" },
    { name: `${prefix}_no`, referencedColumn: "orderNo" },
  ] as unknown as RelationColumnOption;

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["cfkf_line", "cfkf_receipt", "cfkf_invoice", "cfkf_doc", "cfkf_card_pay", "cfkf_pay", "cfkf_order"];

describe.each(drivers)(
  "[Integration][$label] filters, counts and joins match every column of a foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);
    const titles = (rows: any[]) => rows.map((row) => row.title);
    const notes = (rows: any[]) => rows.map((row) => row.note);
    const byKey = { region: "ASC", orderNo: "ASC" } as any;

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
      @Entity({ name: "cfkf_order" })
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
        lineCount?: number;
      }

      @Entity({ name: "cfkf_line" })
      class Line {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) note!: string;
        @ManyToOne(() => Order, (o: Order) => o.lines)
        @RelationColumn(orderKey("order"))
        order?: Order | null;
      }

      @Entity({ name: "cfkf_receipt" })
      class Receipt {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) code!: string;
        @OneToOne(() => Order)
        @RelationColumn(orderKey("receipt"))
        order?: Order | null;
      }

      @Entity({ name: "cfkf_doc" })
      @Inheritance({ strategy: "JOINED" })
      @DiscriminatorColumn({ name: "dtype" })
      class Doc {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) title!: string;
      }

      @Entity({ name: "cfkf_invoice" })
      @DiscriminatorValue("invoice")
      class Invoice extends Doc {
        @ManyToOne(() => Order, () => undefined)
        @RelationColumn(orderKey("order"))
        order?: Order | null;
      }

      @Entity({ name: "cfkf_pay" })
      @Inheritance({ strategy: "TABLE_PER_CLASS" })
      class Pay {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "int" }) amount!: number;
      }

      @Entity({ name: "cfkf_card_pay" })
      @DiscriminatorValue("card")
      class CardPay extends Pay {
        @ManyToOne(() => Order, () => undefined)
        @RelationColumn(orderKey("order"))
        order?: Order | null;
      }

      return { Order, Line, Receipt, Doc, Invoice, Pay, CardPay };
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
      await rawQuery(
        `INSERT INTO ${q("cfkf_order")} (${q("region")}, ${q("order_no")}, ${q("title")}) VALUES ('kr', 1, 'kr1'), ('kr', 2, 'kr2'), ('us', 1, 'us1'), ('us', 2, 'us2')`,
      );
      await rawQuery(
        `INSERT INTO ${q("cfkf_line")} (${q("note")}, ${q("order_region")}, ${q("order_no")}) VALUES ('a', 'kr', 2), ('b', 'kr', 1), ('c', 'kr', 2), ('d', 'us', 1)`,
      );
      await rawQuery(
        `INSERT INTO ${q("cfkf_receipt")} (${q("code")}, ${q("receipt_region")}, ${q("receipt_no")}) VALUES ('r-kr2', 'kr', 2)`,
      );
      await conn.em.save(E.Invoice, { title: "inv", order_region: "kr", order_no: 2 } as any);
      await conn.em.save(E.CardPay, { amount: 5, order_region: "kr", order_no: 1 } as any);
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    it("correlates the relation filters of where on every column", async () => {
      expect(titles(await conn.em.find(E.Order, { where: { lines: { some: { note: "b" } } }, orderBy: byKey } as any))).toEqual(["kr1"]);
      expect(titles(await conn.em.find(E.Order, { where: { lines: { none: {} } }, orderBy: byKey } as any))).toEqual(["us2"]);
      expect(
        titles(await conn.em.find(E.Order, { where: { lines: { every: { note: "b" } } }, orderBy: byKey } as any)),
      ).toEqual(["kr1", "us2"]);
      expect(
        notes(await conn.em.find(E.Line, { where: { order: { is: { title: "kr1" } } }, orderBy: { note: "ASC" } } as any)),
      ).toEqual(["b"]);
      expect(
        titles(await conn.em.find(E.Order, { where: { receipt: { is: { code: "r-kr2" } } }, orderBy: byKey } as any)),
      ).toEqual(["kr2"]);
      const receipts = await conn.em.find(E.Receipt, { where: { order: { is: { title: "kr2" } } } } as any);
      expect(receipts.map((receipt: any) => receipt.code)).toEqual(["r-kr2"]);
    });

    it("counts a collection per entity of a key over several columns", async () => {
      const orders = await conn.em.find(E.Order, { withCount: { lineCount: "lines" }, orderBy: byKey } as any);
      expect(orders.map((order: any) => [order.title, order.lineCount])).toEqual([
        ["kr1", 1],
        ["kr2", 2],
        ["us1", 1],
        ["us2", 0],
      ]);
    });

    it("joins and correlates the relations of SelectQueryBuilder on every column", async () => {
      const lines = await conn.em
        .createQueryBuilder(E.Line, "l")
        .leftJoinRelationAndSelect("order", "o")
        .orderBy({ note: "ASC" } as any)
        .getMany();
      expect(lines.map((line: any) => [line.note, line.order?.title])).toEqual([
        ["a", "kr2"],
        ["b", "kr1"],
        ["c", "kr2"],
        ["d", "us1"],
      ]);

      const joined = await conn.em
        .createQueryBuilder(E.Order, "o")
        .leftJoinRelation("lines", "ln")
        .where("ln.note" as any, "b")
        .getMany();
      expect(titles(joined)).toEqual(["kr1"]);

      const receipts = await conn.em
        .createQueryBuilder(E.Receipt, "r")
        .leftJoinRelationAndSelect("order", "o")
        .getMany();
      expect(receipts.map((receipt: any) => receipt.order?.title)).toEqual(["kr2"]);

      const orders = () => conn.em.createQueryBuilder(E.Order, "o").orderBy(byKey);
      expect(titles(await orders().whereHas("lines", (q: any) => q.where("note", "b")).getMany())).toEqual(["kr1"]);
      expect(titles(await orders().whereNotHas("lines").getMany())).toEqual(["us2"]);
      const lineFilter = await conn.em
        .createQueryBuilder(E.Line, "l")
        .whereHas("order", (q: any) => q.where("title", "kr1"))
        .getMany();
      expect(notes(lineFilter)).toEqual(["b"]);
      const counted = await orders().withCount("lines", "lineCount").getRawMany();
      expect(counted.map((row: any) => [row.title, Number(row.lineCount)])).toEqual([
        ["kr1", 1],
        ["kr2", 2],
        ["us1", 1],
        ["us2", 0],
      ]);
    });

    it("reads the key columns of JOINED and TABLE_PER_CLASS subclasses", async () => {
      const [invoice] = await conn.em.find(E.Invoice, { relations: ["order"] } as any);
      expect(invoice).toMatchObject({ order_region: "kr", order_no: 2, order: { title: "kr2" } });
      const [doc] = await conn.em.find(E.Doc, {});
      expect(doc).toBeInstanceOf(E.Invoice);
      expect(doc).toMatchObject({ order_region: "kr", order_no: 2 });

      const [card] = await conn.em.find(E.CardPay, { relations: ["order"] } as any);
      expect(card).toMatchObject({ order_region: "kr", order_no: 1, order: { title: "kr1" } });
      const [pay] = await conn.em.find(E.Pay, {});
      expect(pay).toBeInstanceOf(E.CardPay);
      expect(pay).toMatchObject({ order_region: "kr", order_no: 1 });
    });
  },
);
