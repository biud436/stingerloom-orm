/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `synchronize` creates a foreign key over several columns (MySQL/MariaDB +
 * PostgreSQL): the FK columns typed after the target's key columns, one
 * constraint over all of them in declaration order with its actions, and
 * one unique index over an owning `@OneToOne`'s columns. A list that names
 * the key columns out of order is declared in the key's order, which MySQL
 * and MariaDB require. A second boot finds the constraint by name and leaves
 * it alone, and a table that lacks the columns gets them and the constraint.
 *
 * SQLite: __tests__/integration/sqlite/composite-foreign-key-sync.test.ts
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
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** Children before the parent, so DROP never trips a constraint. */
const TABLES = ["cfks_line", "cfks_receipt", "cfks_swapped", "cfks_late", "cfks_order"];

describe.each(drivers)(
  "[Integration][$label] synchronize creates a foreign key over several columns",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    function defineEntities() {
      @Entity({ name: "cfks_order" })
      class Order {
        @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
        @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
      }

      @Entity({ name: "cfks_line" })
      class Line {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Order, () => undefined, { onDelete: "CASCADE" })
        @RelationColumn([
          { name: "order_region", referencedColumn: "region", nullable: false },
          { name: "order_no", referencedColumn: "orderNo", nullable: false },
        ])
        order!: Order;
      }

      @Entity({ name: "cfks_receipt" })
      class Receipt {
        @PrimaryGeneratedColumn() id!: number;
        @OneToOne(() => Order)
        @RelationColumn([
          { name: "receipt_region", referencedColumn: "region" },
          { name: "receipt_no", referencedColumn: "order_no" },
        ])
        order!: Order | null;
      }

      // The list names the key columns in the reverse of the key's order.
      @Entity({ name: "cfks_swapped" })
      class Swapped {
        @PrimaryGeneratedColumn() id!: number;
        @ManyToOne(() => Order, () => undefined)
        @RelationColumn([
          { name: "sw_no", referencedColumn: "orderNo" },
          { name: "sw_region", referencedColumn: "region" },
        ])
        order!: Order | null;
      }

      return [Order, Line, Receipt, Swapped];
    }

    /** Each foreign key on `table`: its columns and referenced columns in order. */
    async function foreignKeys(table: string): Promise<Array<{ name: string; from: string[]; to: string[]; onDelete: string }>> {
      if (type === "postgres") {
        const result = await rawQuery(
          `SELECT c.conname AS name,
                  (SELECT array_agg(a.attname ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(num, ord)
                     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num) AS from_cols,
                  (SELECT array_agg(a.attname ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY k(num, ord)
                     JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num) AS to_cols,
                  c.confdeltype AS del
             FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
            WHERE c.contype = 'f' AND t.relname = '${table}'`,
        );
        const rows: any[] = Array.isArray(result) ? result : (result?.rows ?? []);
        const list = (v: any): string[] => (Array.isArray(v) ? v : String(v).replace(/[{}]/g, "").split(","));
        return rows.map((row) => ({
          name: row.name,
          from: list(row.from_cols),
          to: list(row.to_cols),
          onDelete: row.del === "c" ? "CASCADE" : "NO ACTION",
        }));
      }
      const rows = (await rawQuery(
        `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_COLUMN_NAME AS ref, r.DELETE_RULE AS del
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = '${table}' AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      )) as any[];
      const byName = new Map<string, { name: string; from: string[]; to: string[]; onDelete: string }>();
      for (const row of rows) {
        const fk = byName.get(row.name) ?? { name: row.name, from: [] as string[], to: [] as string[], onDelete: row.del };
        fk.from.push(row.col);
        fk.to.push(row.ref);
        byName.set(row.name, fk);
      }
      return [...byName.values()];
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
        () => ({ entities: defineEntities() }),
      );
    }, 60000);

    afterAll(async () => {
      // The last test's second connection replaces the shared client and
      // drops the tables itself before closing it.
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    it("declares one constraint over every column, in order, with its action", async () => {
      const [fk, ...rest] = await foreignKeys("cfks_line");
      expect(rest).toEqual([]);
      expect(fk.from).toEqual(["order_region", "order_no"]);
      expect(fk.to).toEqual(["region", "order_no"]);
      expect(fk.onDelete).toBe("CASCADE");
    });

    it("declares a list that names the key columns out of order in the key's order", async () => {
      const [fk, ...rest] = await foreignKeys("cfks_swapped");
      expect(rest).toEqual([]);
      expect(fk.from).toEqual(["sw_region", "sw_no"]);
      expect(fk.to).toEqual(["region", "order_no"]);
    });

    it("refuses a row whose key matches no target, and cascades a delete", async () => {
      await rawQuery(`INSERT INTO ${q("cfks_order")} (${q("region")}, ${q("order_no")}) VALUES ('kr', 1), ('us', 1)`);
      await rawQuery(`INSERT INTO ${q("cfks_line")} (${q("order_region")}, ${q("order_no")}) VALUES ('kr', 1), ('us', 1)`);
      await expect(
        rawQuery(`INSERT INTO ${q("cfks_line")} (${q("order_region")}, ${q("order_no")}) VALUES ('kr', 2)`),
      ).rejects.toThrow();

      await rawQuery(`DELETE FROM ${q("cfks_order")} WHERE ${q("region")} = 'kr' AND ${q("order_no")} = 1`);
      const rows = (await rawQuery(`SELECT ${q("order_region")} AS r FROM ${q("cfks_line")}`)) as any;
      const list: any[] = Array.isArray(rows) ? rows : rows.rows;
      expect(list.map((row) => row.r)).toEqual(["us"]);
    });

    it("gives the owning OneToOne one unique index over its columns", async () => {
      const [fk] = await foreignKeys("cfks_receipt");
      expect(fk.from).toEqual(["receipt_region", "receipt_no"]);
      await rawQuery(`INSERT INTO ${q("cfks_order")} (${q("region")}, ${q("order_no")}) VALUES ('jp', 7)`);
      await rawQuery(`INSERT INTO ${q("cfks_receipt")} (${q("receipt_region")}, ${q("receipt_no")}) VALUES ('jp', 7)`);
      await expect(
        rawQuery(`INSERT INTO ${q("cfks_receipt")} (${q("receipt_region")}, ${q("receipt_no")}) VALUES ('jp', 7)`),
      ).rejects.toThrow();
    });

    it("leaves the constraint alone on a second boot, and adds it to a table that lacks the columns", async () => {
      await rawQuery(`CREATE TABLE ${q("cfks_late")} (${q("id")} INT PRIMARY KEY)`);
      const again = await createTestConnection(
        { ...options, synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          const [Order, Line, Receipt, Swapped] = defineEntities();
          @Entity({ name: "cfks_late" })
          class Late {
            @PrimaryColumn({ type: "int" }) id!: number;
            @ManyToOne(() => Order, () => undefined)
            @RelationColumn([
              { name: "late_no", referencedColumn: "order_no" },
              { name: "late_region", referencedColumn: "region" },
            ])
            order!: any;
          }
          return { entities: [Order, Line, Receipt, Swapped, Late] };
        },
      );
      try {
        expect(await foreignKeys("cfks_line")).toHaveLength(1);
        expect(await foreignKeys("cfks_swapped")).toHaveLength(1);
        const [late] = await foreignKeys("cfks_late");
        expect(late.from).toEqual(["late_region", "late_no"]);
        expect(late.to).toEqual(["region", "order_no"]);
      } finally {
        await dropAll();
        await again.cleanup();
      }
    }, 60000);
  },
);
