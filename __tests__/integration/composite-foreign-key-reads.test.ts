/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Reads match a foreign key over several columns on every column
 * (MySQL/MariaDB + PostgreSQL): the JOIN of a to-one relation, the batched
 * loads of collections and inverse OneToOne relations, paged collections,
 * cursor pages and lazy relations. Orders (kr, 1) and (kr, 2) share the
 * first key column, so a read that matched on that column alone would mix
 * their rows up.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-reads.test.ts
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
const columns = (list: RelationColumnOption[]) => list as unknown as RelationColumnOption;

const orderKey = (prefix: string) =>
  columns([
    { name: `${prefix}_region`, referencedColumn: "region" },
    { name: `${prefix}_no`, referencedColumn: "orderNo" },
  ]);

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["cfkr_line", "cfkr_receipt", "cfkr_lazy_line", "cfkr_order"];

describe.each(drivers)(
  "[Integration][$label] reads match every column of a foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);
    const titleOf = (entity: any) => entity?.title ?? null;

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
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

      @Entity({ name: "cfkr_lazy_line" })
      class LazyLine {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Order, () => undefined, { lazy: true })
        @RelationColumn(orderKey("order"))
        order!: any;
      }

      return { Order, Line, Receipt, LazyLine };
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
        `INSERT INTO ${q("cfkr_order")} (${q("region")}, ${q("order_no")}, ${q("title")}) VALUES ('kr', 1, 'kr1'), ('kr', 2, 'kr2'), ('us', 1, 'us1')`,
      );
      await rawQuery(
        `INSERT INTO ${q("cfkr_line")} (${q("note")}, ${q("order_region")}, ${q("order_no")}) VALUES ('a', 'kr', 2), ('b', 'kr', 1), ('c', 'kr', 2), ('d', 'us', 1), ('e', NULL, NULL)`,
      );
      await rawQuery(
        `INSERT INTO ${q("cfkr_receipt")} (${q("code")}, ${q("receipt_region")}, ${q("receipt_no")}) VALUES ('r-kr2', 'kr', 2), ('r-us1', 'us', 1)`,
      );
      await rawQuery(
        `INSERT INTO ${q("cfkr_lazy_line")} (${q("order_region")}, ${q("order_no")}) VALUES ('kr', 2), ('kr', 1)`,
      );
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    it("JOINs a ManyToOne and an owning OneToOne on every column", async () => {
      const lines = await conn.em.find(E.Line, { relations: ["order"], orderBy: { note: "ASC" } } as any);
      expect(lines.map((line: any) => [line.note, titleOf(line.order)])).toEqual([
        ["a", "kr2"],
        ["b", "kr1"],
        ["c", "kr2"],
        ["d", "us1"],
        ["e", null],
      ]);
      expect(lines[0]).toMatchObject({ order_region: "kr", order_no: 2 });

      const receipts = await conn.em.find(E.Receipt, { relations: ["order"], orderBy: { code: "ASC" } } as any);
      expect(receipts.map((receipt: any) => titleOf(receipt.order))).toEqual(["kr2", "us1"]);
    });

    it("loads a OneToMany, paged per parent too, and an inverse OneToOne by every column", async () => {
      const orders = await conn.em.find(E.Order, {
        relations: ["lines", "receipt"],
        orderBy: { region: "ASC", orderNo: "ASC" },
      } as any);
      expect(
        orders.map((order: any) => [
          order.title,
          order.lines.map((line: any) => line.note).sort(),
          order.receipt?.code ?? null,
        ]),
      ).toEqual([
        ["kr1", ["b"], null],
        ["kr2", ["a", "c"], "r-kr2"],
        ["us1", ["d"], "r-us1"],
      ]);

      const paged = await conn.em.find(E.Order, {
        relations: { lines: { take: 1, orderBy: { note: "DESC" } } },
        orderBy: { region: "ASC", orderNo: "ASC" },
      } as any);
      expect(paged.map((order: any) => order.lines.map((line: any) => line.note))).toEqual([["b"], ["c"], ["d"]]);
    });

    it("loads the ManyToOne of a cursor page and a lazy ManyToOne by every column", async () => {
      const page = await conn.em.findWithCursor(E.Line, {
        orderBy: "id",
        direction: "ASC",
        take: 10,
        relations: ["order"],
      } as any);
      expect(page.data.map((line: any) => titleOf(line.order))).toEqual(["kr2", "kr1", "kr2", "us1", null]);

      const lazy = await conn.em.find(E.LazyLine, { orderBy: { id: "ASC" } } as any);
      expect(await Promise.all(lazy.map(async (line: any) => titleOf(await line.order)))).toEqual(["kr2", "kr1"]);
    });
  },
);
