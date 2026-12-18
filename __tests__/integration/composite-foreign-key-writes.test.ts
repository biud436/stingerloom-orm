/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The write paths bind every column of a foreign key over several columns
 * (MySQL/MariaDB + PostgreSQL): save(), saveMany(), insertMany(), upsert()
 * and batchUpsert() take each column from the related instance and clear
 * them all on `null`.
 *
 * The rows are read back with SQL: the read paths are not covered here.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-writes.test.ts
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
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

/** Children before the parent, so DROP never trips a constraint. */
const TABLES = ["cfkw_line", "cfkw_receipt", "cfkw_order"];

describe.each(drivers)(
  "[Integration][$label] writes bind every column of a foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
      @Entity({ name: "cfkw_order" })
      class Order {
        @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
        @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
      }

      @Entity({ name: "cfkw_line" })
      class Line {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 20, nullable: true }) note?: string;
        @ManyToOne(() => Order, () => undefined)
        @RelationColumn(
          columns([
            { name: "order_region", referencedColumn: "region" },
            { name: "order_no", referencedColumn: "orderNo" },
          ]),
        )
        order!: Order | null;
      }

      @Entity({ name: "cfkw_receipt" })
      class Receipt {
        @PrimaryColumn({ type: "int" }) id!: number;
        @Column({ type: "varchar", length: 20 }) code!: string;
        @OneToOne(() => Order)
        @RelationColumn(
          columns([
            { name: "receipt_region", referencedColumn: "region" },
            { name: "receipt_no", referencedColumn: "order_no" },
          ]),
        )
        order!: Order | null;
      }

      return { Order, Line, Receipt };
    }
    let Order: ReturnType<typeof defineEntities>["Order"];
    let Line: ReturnType<typeof defineEntities>["Line"];
    let Receipt: ReturnType<typeof defineEntities>["Receipt"];
    type Order = InstanceType<typeof Order>;

    const kr1 = { region: "kr", orderNo: 1 } as Order;
    const kr2 = { region: "kr", orderNo: 2 } as Order;
    const us1 = { region: "us", orderNo: 1 } as Order;

    async function keysOf(table: string, a: string, b: string): Promise<unknown[][]> {
      const result = (await rawQuery(
        `SELECT ${q(a)} AS a, ${q(b)} AS b FROM ${q(table)} ORDER BY ${q("id")}`,
      )) as any;
      const rows: any[] = Array.isArray(result) ? result : result.rows;
      return rows.map((row) => [row.a, row.b === null ? null : Number(row.b)]);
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
          ({ Order, Line, Receipt } = defineEntities());
          return { entities: [Order, Line, Receipt] };
        },
      );
      await rawQuery(
        `INSERT INTO ${q("cfkw_order")} (${q("region")}, ${q("order_no")}) VALUES ('kr', 1), ('kr', 2), ('us', 1)`,
      );
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    beforeEach(async () => {
      await rawQuery(`DELETE FROM ${q("cfkw_line")}`);
      await rawQuery(`DELETE FROM ${q("cfkw_receipt")}`);
    });

    it("save() inserts every column, moves the row on update, and clears them on null", async () => {
      const line = await conn.em.save(Line, { note: "a", order: kr2 });
      await conn.em.save(Line, { note: "b", order: null });
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 2],
        [null, null],
      ]);

      await conn.em.save(Line, { id: line.id, order: us1 });
      expect((await keysOf("cfkw_line", "order_region", "order_no"))[0]).toEqual(["us", 1]);
      await conn.em.save(Line, { id: line.id, order: null });
      expect((await keysOf("cfkw_line", "order_region", "order_no"))[0]).toEqual([null, null]);
    });

    it("saveMany() and insertMany() bind every column per row", async () => {
      const saved = await conn.em.saveMany(Line, [
        { note: "a", order: kr1 },
        { note: "b", order: kr2 },
      ]);
      await conn.em.saveMany(Line, [
        { id: saved[0].id, order: us1 },
        { id: saved[1].id, order: null },
      ]);
      await conn.em.insertMany(Line, [{ note: "c", order: kr1 }, { note: "d" }]);

      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["us", 1],
        [null, null],
        ["kr", 1],
        [null, null],
      ]);
    });

    it("upsert() and batchUpsert() insert the key and move it on conflict", async () => {
      await conn.em.upsert(Receipt, { id: 1, code: "r1", order: kr1 });
      await conn.em.upsert(Receipt, { id: 1, code: "r1", order: kr2 });
      await conn.em.batchUpsert(Receipt, [
        { id: 2, code: "r2", order: us1 },
        { id: 3, code: "r3", order: kr1 },
      ]);
      await conn.em.batchUpsert(Receipt, [
        { id: 2, code: "r2", order: null },
        { id: 3, code: "r3", order: kr1 },
      ]);

      expect(await keysOf("cfkw_receipt", "receipt_region", "receipt_no")).toEqual([
        ["kr", 2],
        [null, null],
        ["kr", 1],
      ]);
    });

    it("lets the database refuse a key that matches no target", async () => {
      await expect(
        conn.em.save(Line, { order: { region: "kr", orderNo: 9 } as Order }),
      ).rejects.toThrow();
    });
  },
);
