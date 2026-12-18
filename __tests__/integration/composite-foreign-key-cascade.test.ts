/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The save and removal cascades match rows by every column of a foreign key
 * over several columns (MySQL/MariaDB + PostgreSQL). Two parents share the
 * first key column, so a cascade that matched on that column alone would
 * reach the rows of both.
 *
 * The rows are read back with SQL: the read paths are not covered here.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-cascade.test.ts
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  DeletedAt,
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

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["cfkc_line", "cfkc_receipt", "cfkc_shipment", "cfkc_label", "cfkc_order"];

describe.each(drivers)(
  "[Integration][$label] cascades match every column of a foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
      @Entity({ name: "cfkc_order" })
      class Order {
        @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
        @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
        @DeletedAt() deletedAt?: Date | null;
        // Typed loosely: the decorator metadata would read the classes below
        // before they are declared.
        @OneToMany(() => Line, { mappedBy: "order", cascade: true })
        lines?: any[];
        @OneToOne(() => Receipt, { inverseSide: "order", cascade: true })
        receipt?: any;
      }

      @Entity({ name: "cfkc_line" })
      class Line {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) note!: string;
        @DeletedAt() deletedAt?: Date | null;
        @ManyToOne(() => Order, (o: Order) => o.lines)
        @RelationColumn(
          columns([
            { name: "order_region", referencedColumn: "region" },
            { name: "order_no", referencedColumn: "orderNo" },
          ]),
        )
        order?: Order | null;
      }

      @Entity({ name: "cfkc_receipt" })
      class Receipt {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20 }) code!: string;
        @OneToOne(() => Order)
        @RelationColumn(
          columns([
            { name: "receipt_region", referencedColumn: "region" },
            { name: "receipt_no", referencedColumn: "orderNo" },
          ]),
        )
        order?: Order | null;
      }

      @Entity({ name: "cfkc_label" })
      class Label {
        @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
        @PrimaryColumn({ type: "varchar", length: 8 }) code!: string;
      }

      @Entity({ name: "cfkc_shipment" })
      class Shipment {
        @PrimaryGeneratedColumn() id!: number;
        @OneToOne(() => Label, { cascade: ["delete"] })
        @RelationColumn(
          columns([
            { name: "label_region", referencedColumn: "region" },
            { name: "label_code", referencedColumn: "code" },
          ]),
        )
        label?: Label | null;
      }

      return { Order, Line, Receipt, Label, Shipment };
    }
    let E: ReturnType<typeof defineEntities>;

    async function rows(sql: string): Promise<any[]> {
      const result = (await rawQuery(sql)) as any;
      return Array.isArray(result) ? result : result.rows;
    }

    async function lines(): Promise<unknown[][]> {
      return (
        await rows(
          `SELECT ${q("note")} AS note, ${q("order_region")} AS r, ${q("order_no")} AS n, ${q("deletedAt")} AS gone FROM ${q("cfkc_line")} ORDER BY ${q("note")}`,
        )
      ).map((row) => [row.note, row.r, Number(row.n), row.gone ? "deleted" : "live"]);
    }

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
      await conn.cleanup();
    });

    beforeEach(async () => {
      for (const table of TABLES) await rawQuery(`DELETE FROM ${q(table)}`);
      for (const [region, orderNo] of [["kr", 1], ["kr", 2], ["us", 1]] as const) {
        await conn.em.save(E.Order, {
          region,
          orderNo,
          lines: [{ note: `${region}${orderNo}` }],
          receipt: { code: `r-${region}${orderNo}` },
        } as any);
      }
    });

    it("save writes the parent's key into every column of its children and its counterpart", async () => {
      expect(await lines()).toEqual([
        ["kr1", "kr", 1, "live"],
        ["kr2", "kr", 2, "live"],
        ["us1", "us", 1, "live"],
      ]);
      const receipts = await rows(
        `SELECT ${q("code")} AS code, ${q("receipt_region")} AS r, ${q("receipt_no")} AS n FROM ${q("cfkc_receipt")} ORDER BY ${q("code")}`,
      );
      expect(receipts.map((row) => [row.code, row.r, Number(row.n)])).toEqual([
        ["r-kr1", "kr", 1],
        ["r-kr2", "kr", 2],
        ["r-us1", "us", 1],
      ]);
    });

    it("delete removes only the dependents of the deleted parents", async () => {
      await conn.em.delete(E.Order, { region: "kr", orderNo: 1 } as any);
      expect((await lines()).map((line) => line[0])).toEqual(["kr2", "us1"]);

      await conn.em.delete(E.Order, { region: "kr" } as any);
      expect((await lines()).map((line) => line[0])).toEqual(["us1"]);
      const receipts = await rows(`SELECT ${q("code")} AS code FROM ${q("cfkc_receipt")}`);
      expect(receipts.map((row) => row.code)).toEqual(["r-us1"]);
    });

    it("softDelete and restore reach only the dependents of the parent", async () => {
      await conn.em.softDelete(E.Order, { region: "kr", orderNo: 1 } as any);
      expect((await lines()).map((line) => line[3])).toEqual(["deleted", "live", "live"]);

      await conn.em.restore(E.Order, { region: "kr", orderNo: 1 } as any);
      expect((await lines()).map((line) => line[3])).toEqual(["live", "live", "live"]);
    });

    it("delete removes only the target the owning row held", async () => {
      await rawQuery(
        `INSERT INTO ${q("cfkc_label")} (${q("region")}, ${q("code")}) VALUES ('kr', 'a'), ('kr', 'b')`,
      );
      const first = await conn.em.save(E.Shipment, { label: { region: "kr", code: "a" } as any });
      await conn.em.save(E.Shipment, { label: { region: "kr", code: "b" } as any });

      await conn.em.delete(E.Shipment, { id: first.id });
      const labels = await rows(`SELECT ${q("code")} AS code FROM ${q("cfkc_label")}`);
      expect(labels.map((row) => row.code)).toEqual(["b"]);
    });
  },
);
