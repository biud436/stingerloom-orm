/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: the write paths bind every column of a foreign key over several
 * columns — save(), saveMany(), insertMany(), upsert(), batchUpsert() and
 * createInsertBuilder() — from the related instance, clear them all on
 * `null`, and refuse a value that cannot stand for the whole key.
 *
 * The rows are read back with SQL: the read paths are not covered here.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-writes.test.ts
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
  OneToOne,
  RelationColumn,
} from "../../../src";
import type { RelationColumnOption } from "../../../src";
import { clearMappingScanners } from "../helpers/scanners";

/** The option type does not offer a list yet. */
const columns = (list: RelationColumnOption[]) => list as unknown as RelationColumnOption;

function makeEntities() {
  clearMappingScanners();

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

  /** Declares a @Column for each FK column as well. */
  @Entity({ name: "cfkw_tag" })
  class Tag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 8, name: "tag_region", nullable: true }) tagRegion?: string | null;
    @Column({ type: "int", name: "tag_no", nullable: true }) tagNo?: number | null;
    @ManyToOne(() => Order, () => undefined)
    @RelationColumn(
      columns([
        { name: "tag_region", referencedColumn: "region" },
        { name: "tag_no", referencedColumn: "orderNo" },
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

  return { entities: [Order, Line, Tag, Receipt], Order, Line, Tag, Receipt };
}

describe("[Integration] SQLite: writes bind every column of a foreign key over several columns", () => {
  let conn: TestConnectionResult;
  let E: ReturnType<typeof makeEntities>;

  const keysOf = async (table: string, a: string, b: string) =>
    (
      (await conn.em.query(
        `SELECT "${a}" AS a, "${b}" AS b FROM "${table}" ORDER BY "id"`,
      )) as any[]
    ).map((row) => [row.a, row.b]);

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      () => {
        E = makeEntities();
        return { entities: E.entities };
      },
    );
    await conn.em.query(
      `INSERT INTO "cfkw_order" ("region", "order_no") VALUES ('kr', 1), ('kr', 2), ('us', 1)`,
    );
  });

  afterAll(async () => {
    await conn.cleanup();
  });

  beforeEach(async () => {
    for (const table of ["cfkw_line", "cfkw_tag", "cfkw_receipt"]) {
      await conn.em.query(`DELETE FROM "${table}"`);
    }
  });

  describe("save()", () => {
    it("inserts every column from the related instance, and NULLs for null", async () => {
      await conn.em.save(E.Line, { note: "a", order: { region: "kr", orderNo: 2 } as any });
      await conn.em.save(E.Line, { note: "b", order: null });
      await conn.em.save(E.Line, { note: "c" });

      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 2],
        [null, null],
        [null, null],
      ]);
    });

    it("moves the row to another parent on update and clears every column on null", async () => {
      const line = await conn.em.save(E.Line, { note: "a", order: { region: "kr", orderNo: 1 } as any });
      await conn.em.save(E.Line, { id: line.id, order: { region: "us", orderNo: 1 } as any });
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([["us", 1]]);

      await conn.em.save(E.Line, { id: line.id, note: "b" });
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([["us", 1]]);

      await conn.em.save(E.Line, { id: line.id, order: null });
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([[null, null]]);
    });

    it("writes the declared @Column properties, which the related instance overrides", async () => {
      await conn.em.save(E.Tag, { tagRegion: "kr", tagNo: 2 });
      await conn.em.save(E.Tag, { order: { region: "us", orderNo: 1 } as any });

      expect(await keysOf("cfkw_tag", "tag_region", "tag_no")).toEqual([
        ["kr", 2],
        ["us", 1],
      ]);
    });

    it("reads each column under its own name when no related instance gives the key", async () => {
      await conn.em.save(E.Line, { note: "a", order_region: "kr", order_no: 2 } as any);
      // A related instance without its key yet, as a cascade saves it.
      await conn.em.save(E.Line, { note: "b", order: {} as any, order_region: "us", order_no: 1 } as any);
      await conn.em.insertMany(E.Line, [{ note: "c", order_region: "kr", order_no: 1 } as any]);

      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 2],
        ["us", 1],
        ["kr", 1],
      ]);
    });

    it("refuses a related instance that gives only part of the key", async () => {
      await expect(
        conn.em.save(E.Line, { order: { region: "kr" } as any }),
      ).rejects.toThrow(/over several columns \(order_region, order_no\).*no value for "orderNo"/);
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([]);
    });

    it("refuses a bare value, which cannot stand for the whole key", async () => {
      await expect(conn.em.save(E.Line, { order: 1 as any })).rejects.toThrow(
        /"order" holds a foreign key over several columns \(order_region, order_no\), so the number it received cannot stand for it/,
      );
    });

    it("lets the database refuse a key that matches no target", async () => {
      await expect(
        conn.em.save(E.Line, { order: { region: "kr", orderNo: 9 } as any }),
      ).rejects.toThrow(/FOREIGN KEY/);
    });
  });

  describe("saveMany()", () => {
    it("inserts and then moves each row by its related instance", async () => {
      const saved = await conn.em.saveMany(E.Line, [
        { note: "a", order: { region: "kr", orderNo: 1 } as any },
        { note: "b", order: { region: "kr", orderNo: 2 } as any },
      ]);
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 1],
        ["kr", 2],
      ]);

      await conn.em.saveMany(E.Line, [
        { id: saved[0].id, order: { region: "us", orderNo: 1 } as any },
        { id: saved[1].id, order: null },
      ]);
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["us", 1],
        [null, null],
      ]);
    });
  });

  describe("insertMany()", () => {
    it("binds every column per row, NULL where a row states nothing", async () => {
      await conn.em.insertMany(E.Line, [
        { note: "a", order: { region: "kr", orderNo: 1 } as any },
        { note: "b", order: null },
        { note: "c" },
        { note: "d", order: { region: "us", orderNo: 1 } as any },
      ]);
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 1],
        [null, null],
        [null, null],
        ["us", 1],
      ]);
    });

    it("fills a declared column a row leaves unset from the relation", async () => {
      await conn.em.insertMany(E.Tag, [
        { tagRegion: "kr", tagNo: 2 },
        { order: { region: "us", orderNo: 1 } as any },
      ]);
      expect(await keysOf("cfkw_tag", "tag_region", "tag_no")).toEqual([
        ["kr", 2],
        ["us", 1],
      ]);
    });
  });

  describe("upsert() / batchUpsert()", () => {
    it("inserts the key and moves it on conflict", async () => {
      await conn.em.upsert(E.Receipt, { id: 1, code: "r1", order: { region: "kr", orderNo: 1 } as any });
      await conn.em.upsert(E.Receipt, { id: 1, code: "r1", order: { region: "kr", orderNo: 2 } as any });
      expect(await keysOf("cfkw_receipt", "receipt_region", "receipt_no")).toEqual([["kr", 2]]);
    });

    it("binds every column per row of a batch", async () => {
      await conn.em.batchUpsert(E.Receipt, [
        { id: 1, code: "r1", order: { region: "kr", orderNo: 1 } as any },
        { id: 2, code: "r2", order: { region: "us", orderNo: 1 } as any },
      ]);
      await conn.em.batchUpsert(E.Receipt, [
        { id: 1, code: "r1", order: { region: "kr", orderNo: 2 } as any },
        { id: 2, code: "r2", order: null },
      ]);
      expect(await keysOf("cfkw_receipt", "receipt_region", "receipt_no")).toEqual([
        ["kr", 2],
        [null, null],
      ]);
    });

    it("insertIgnore() writes the key and leaves a conflicting row alone", async () => {
      await conn.em.insertIgnore(E.Receipt, { id: 1, code: "r1", order: { region: "kr", orderNo: 1 } as any });
      await conn.em.insertIgnore(E.Receipt, { id: 1, code: "r1", order: { region: "us", orderNo: 1 } as any });
      expect(await keysOf("cfkw_receipt", "receipt_region", "receipt_no")).toEqual([["kr", 1]]);
    });

    it("upserts on the declared columns of the key", async () => {
      await conn.em.batchUpsert(E.Tag, [{ id: 1, order: { region: "kr", orderNo: 1 } as any }]);
      await conn.em.upsert(E.Tag, { id: 1, order: { region: "us", orderNo: 1 } as any });
      expect(await keysOf("cfkw_tag", "tag_region", "tag_no")).toEqual([["us", 1]]);
    });
  });

  describe("createInsertBuilder()", () => {
    it("binds every column of a VALUES row", async () => {
      await conn.em
        .createInsertBuilder(E.Line)
        .values([
          { note: "a", order: { region: "kr", orderNo: 2 } as any },
          { note: "b", order: null },
        ])
        .execute();
      expect(await keysOf("cfkw_line", "order_region", "order_no")).toEqual([
        ["kr", 2],
        [null, null],
      ]);
    });

    it("refuses the relation in the column list of an INSERT … SELECT", async () => {
      const source = conn.em.createQueryBuilder(E.Order, "o").select(["region"]);
      expect(() =>
        conn.em.createInsertBuilder(E.Line).values(["order"] as any, source as any).build(),
      ).toThrow(/'Line\.order' holds a foreign key over several columns \(order_region, order_no\)/);
    });
  });
});
