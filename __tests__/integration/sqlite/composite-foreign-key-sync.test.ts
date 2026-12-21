/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: `synchronize` declares a foreign key over several columns inline
 * in CREATE TABLE, its columns typed after the target's key columns, gives
 * an owning `@OneToOne` one unique index over its columns, declares a list
 * that names the key columns out of order in the key's order, and boots
 * again against the existing tables.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-sync.test.ts
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToOne,
  RelationColumn,
} from "../../../src";
import { clearMappingScanners } from "../helpers/scanners";

function makeEntities(): { entities: any[] } {
  clearMappingScanners();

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

  return { entities: [Order, Line, Receipt, Swapped] };
}

describe("[Integration] SQLite: synchronize declares a foreign key over several columns", () => {
  const dbFile = path.join(os.tmpdir(), `stingerloom-cfks-${process.pid}-${Date.now()}.sqlite`);
  let conn: TestConnectionResult;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: dbFile, synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      makeEntities,
    );
  });

  afterAll(async () => {
    await conn.cleanup();
    if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
  });

  it("declares one constraint over every column, in order, with its action", async () => {
    const rows = (await conn.em.query(`PRAGMA foreign_key_list("cfks_line")`)) as any[];
    expect(new Set(rows.map((row) => row.id)).size).toBe(1);
    expect(rows.sort((a, b) => a.seq - b.seq).map((row) => [row.from, row.to])).toEqual([
      ["order_region", "region"],
      ["order_no", "order_no"],
    ]);
    expect(rows[0]).toMatchObject({ table: "cfks_order", on_delete: "CASCADE" });
  });

  it("types each FK column after the column it references", async () => {
    const info = (await conn.em.query(`PRAGMA table_info("cfks_line")`)) as any[];
    const byName = new Map(info.map((col) => [col.name, col]));
    expect(byName.get("order_region")).toMatchObject({ type: "TEXT(8)", notnull: 1 });
    expect(byName.get("order_no")).toMatchObject({ type: "INTEGER", notnull: 1 });
  });

  it("refuses a row whose key matches no target, and cascades a delete", async () => {
    await conn.em.query(`INSERT INTO "cfks_order" ("region", "order_no") VALUES ('kr', 1), ('us', 1)`);
    await conn.em.query(`INSERT INTO "cfks_line" ("order_region", "order_no") VALUES ('kr', 1), ('us', 1)`);
    await expect(
      conn.em.query(`INSERT INTO "cfks_line" ("order_region", "order_no") VALUES ('kr', 2)`),
    ).rejects.toThrow(/FOREIGN KEY/);

    await conn.em.query(`DELETE FROM "cfks_order" WHERE "region" = 'kr' AND "order_no" = 1`);
    const rows = (await conn.em.query(`SELECT "order_region" AS r FROM "cfks_line"`)) as any[];
    expect(rows.map((row) => row.r)).toEqual(["us"]);
  });

  it("gives the owning OneToOne one unique index over its columns", async () => {
    const indexes = (await conn.em.query(`PRAGMA index_list("cfks_receipt")`)) as any[];
    const unique = indexes.filter((index) => index.unique === 1 && index.origin === "c");
    expect(unique).toHaveLength(1);
    const cols = (await conn.em.query(`PRAGMA index_info("${unique[0].name}")`)) as any[];
    expect(cols.sort((a, b) => a.seqno - b.seqno).map((col) => col.name)).toEqual([
      "receipt_region",
      "receipt_no",
    ]);
  });

  it("declares a list that names the key columns out of order in the key's order", async () => {
    const rows = (await conn.em.query(`PRAGMA foreign_key_list("cfks_swapped")`)) as any[];
    expect(rows.sort((a, b) => a.seq - b.seq).map((row) => [row.from, row.to])).toEqual([
      ["sw_region", "region"],
      ["sw_no", "order_no"],
    ]);
  });

  it("boots again against the existing tables", async () => {
    const again = await createTestConnection(
      { type: "sqlite", database: dbFile, synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      makeEntities,
    );
    try {
      const rows = (await again.em.query(`PRAGMA foreign_key_list("cfks_line")`)) as any[];
      expect(rows).toHaveLength(2);
      const swapped = (await again.em.query(`PRAGMA foreign_key_list("cfks_swapped")`)) as any[];
      expect(swapped).toHaveLength(2);
    } finally {
      await again.cleanup();
    }
  });
});
