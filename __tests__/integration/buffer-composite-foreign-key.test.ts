/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WriteBuffer writes and cascades a foreign key over several columns by
 * every column (MySQL/MariaDB + PostgreSQL), through the batched INSERT and
 * UPDATE statements as well. Orders (kr, 1) and (kr, 2) share the first key
 * column, so a delete that matched on that column alone would remove the
 * other order's lines.
 *
 * SQLite: __tests__/integration/sqlite/buffer-composite-foreign-key.test.ts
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
} from "../../src";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../src/core/plugin/buffer/WriteBuffer";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

const orderKey = [
  { name: "order_region", referencedColumn: "region" },
  { name: "order_no", referencedColumn: "orderNo" },
];

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["bcfk_line", "bcfk_order"];

describe.each(drivers)(
  "[Integration][$label] WriteBuffer foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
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
        @RelationColumn(orderKey)
        order!: Order | null;
      }

      return { Order, Line };
    }
    let E: ReturnType<typeof defineEntities>;

    async function dropAll(): Promise<void> {
      for (const table of TABLES) await dropTestTable(table);
    }

    const lines = () =>
      rawQuery(
        `SELECT ${q("note")}, ${q("order_region")}, ${q("order_no")} FROM ${q("bcfk_line")} ORDER BY ${q("note")}`,
      ) as Promise<any[]>;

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
          plugins: [bufferPlugin()],
        } as any,
        () => {
          E = defineEntities();
          return { entities: Object.values(E) };
        },
      );
      await rawQuery(
        `INSERT INTO ${q("bcfk_order")} (${q("region")}, ${q("order_no")}, ${q("title")}) VALUES ('kr', 1, 'kr1'), ('kr', 2, 'kr2')`,
      );
    }, 60000);

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    it("writes every column through the batched INSERT and UPDATE", async () => {
      const buf: WriteBuffer = (conn.em as any).buffer({ batchInsert: true, batchUpdate: true });
      const kr1 = await buf.findOne(E.Order, { where: { region: "kr", orderNo: 1 } } as any);
      buf.persist(Object.assign(new E.Line(), { note: "a", order: kr1 }));
      buf.persist(Object.assign(new E.Line(), { note: "b", order: { region: "kr", orderNo: 2 } }));
      await buf.flush();
      expect(await lines()).toEqual([
        { note: "a", order_region: "kr", order_no: 1 },
        { note: "b", order_region: "kr", order_no: 2 },
      ]);

      const [a, b] = await buf.find(E.Line, { orderBy: { note: "ASC" } } as any);
      a.order = { region: "kr", orderNo: 2 } as any;
      b.order = { region: "kr", orderNo: 1 } as any;
      await buf.flush();
      expect(await lines()).toEqual([
        { note: "a", order_region: "kr", order_no: 2 },
        { note: "b", order_region: "kr", order_no: 1 },
      ]);
    });

    it.each([
      ["row by row", {}],
      ["batched", { batchInsert: true, batchUpdate: true }],
    ])("gives a persisted line the whole key of the loaded order it was added to (%s)", async (_mode, options) => {
      const buf: WriteBuffer = (conn.em as any).buffer(options);
      const kr2: any = await buf.findOne(E.Order, {
        where: { region: "kr", orderNo: 2 },
        relations: ["lines"],
      } as any);
      const line = Object.assign(new E.Line(), { note: "queued" });
      buf.persist(line);
      kr2.lines.push(line);
      expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
      expect(await lines()).toContainEqual({ note: "queued", order_region: "kr", order_no: 2 });
      expect(line.order).toBe(kr2);

      buf.remove(line);
      await buf.flush();
    });

    it("cascades a delete to the children of that order only", async () => {
      const buf: WriteBuffer = (conn.em as any).buffer();
      const kr1 = await buf.findOne(E.Order, { where: { region: "kr", orderNo: 1 } } as any);
      buf.remove(kr1!);
      await buf.flush();
      expect(await lines()).toEqual([{ note: "a", order_region: "kr", order_no: 2 }]);
    });
  },
);
