/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite: the save and removal cascades match rows by every column of a
 * foreign key over several columns. Two parents share the first key column,
 * so a cascade that matched on that column alone would reach the rows of
 * both.
 *
 * The rows are read back with SQL: the read paths are not covered here.
 *
 * MySQL/MariaDB + PostgreSQL: __tests__/integration/composite-foreign-key-cascade.test.ts
 */
import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Column,
  DeletedAt,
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

function makeEntities() {
  clearMappingScanners();

  @Entity({ name: "cfkc_order" })
  class Order {
    @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
    @PrimaryColumn({ type: "int", name: "order_no" }) orderNo!: number;
    @DeletedAt() deletedAt?: Date | null;
    @OneToMany(() => Line, { mappedBy: "order", cascade: true })
    // Typed loosely: the decorator metadata would read the classes below
    // before they are declared.
    lines?: any[];
    @OneToOne(() => Receipt, { inverseSide: "order", cascade: true })
    receipt?: any;
  }

  @Entity({ name: "cfkc_line" })
  class Line {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) note!: string;
    @DeletedAt() deletedAt?: Date | null;
    @ManyToOne(() => Order, (o: Order) => o.lines, { cascade: ["insert"] })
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
    @DeletedAt() deletedAt?: Date | null;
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
    @DeletedAt() deletedAt?: Date | null;
  }

  /** Owns its label and takes it along on removal. Declares the FK columns. */
  @Entity({ name: "cfkc_shipment" })
  class Shipment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 8, name: "label_region", nullable: true }) labelRegion?: string | null;
    @Column({ type: "varchar", length: 8, name: "label_code", nullable: true }) labelCode?: string | null;
    @DeletedAt() deletedAt?: Date | null;
    @OneToOne(() => Label, { cascade: ["delete"] })
    @RelationColumn(
      columns([
        { name: "label_region", referencedColumn: "region" },
        { name: "label_code", referencedColumn: "code" },
      ]),
    )
    label?: Label | null;
  }

  return { entities: [Order, Line, Receipt, Label, Shipment], Order, Line, Receipt, Label, Shipment };
}

describe("[Integration] SQLite: cascades match every column of a foreign key over several columns", () => {
  let conn: TestConnectionResult;
  let E: ReturnType<typeof makeEntities>;

  const rows = async (sql: string) => (await conn.em.query(sql)) as any[];
  const lines = async () =>
    (
      await rows(
        `SELECT "note", "order_region" AS r, "order_no" AS n, "deletedAt" IS NOT NULL AS gone FROM "cfkc_line" ORDER BY "note"`,
      )
    ).map((row) => [row.note, row.r, row.n, row.gone ? "deleted" : "live"]);

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      () => {
        E = makeEntities();
        return { entities: E.entities };
      },
    );
  });

  afterAll(async () => {
    await conn.cleanup();
  });

  beforeEach(async () => {
    for (const table of ["cfkc_line", "cfkc_receipt", "cfkc_shipment", "cfkc_label", "cfkc_order"]) {
      await conn.em.query(`DELETE FROM "${table}"`);
    }
  });

  /** Orders (kr, 1), (kr, 2) and (us, 1), each with one line, saved through the cascade. */
  async function seedOrders(): Promise<void> {
    for (const [region, orderNo] of [["kr", 1], ["kr", 2], ["us", 1]] as const) {
      await conn.em.save(E.Order, {
        region,
        orderNo,
        lines: [{ note: `${region}${orderNo}` }],
        receipt: { code: `r-${region}${orderNo}` },
      } as any);
    }
  }

  describe("save", () => {
    it("writes the parent's key into every column of its children and its counterpart", async () => {
      const line = { note: "a" } as any;
      await conn.em.save(E.Order, { region: "kr", orderNo: 2, lines: [line, { note: "b" }], receipt: { code: "r" } } as any);

      expect(await lines()).toEqual([
        ["a", "kr", 2, "live"],
        ["b", "kr", 2, "live"],
      ]);
      expect(await rows(`SELECT "receipt_region" AS r, "receipt_no" AS n FROM "cfkc_receipt"`)).toEqual([
        { r: "kr", n: 2 },
      ]);
      // The key stays on the child, under each column's name.
      expect(line).toMatchObject({ order_region: "kr", order_no: 2 });
    });

    it("saves a referenced parent first and writes its key", async () => {
      await conn.em.save(E.Line, { note: "a", order: { region: "jp", orderNo: 3 } as any });

      expect(await rows(`SELECT "region" AS r, "order_no" AS n FROM "cfkc_order"`)).toEqual([{ r: "jp", n: 3 }]);
      expect(await lines()).toEqual([["a", "jp", 3, "live"]]);
    });
  });

  describe("delete", () => {
    it("removes only the dependents of the deleted parent", async () => {
      await seedOrders();
      await conn.em.delete(E.Order, { region: "kr", orderNo: 1 } as any);

      expect(await lines()).toEqual([
        ["kr2", "kr", 2, "live"],
        ["us1", "us", 1, "live"],
      ]);
      expect((await rows(`SELECT "code" FROM "cfkc_receipt" ORDER BY "code"`)).map((row) => row.code)).toEqual([
        "r-kr2",
        "r-us1",
      ]);
    });

    it("removes the dependents of every deleted parent, one branch per key", async () => {
      await seedOrders();
      await conn.em.delete(E.Order, { region: "kr" } as any);

      expect(await lines()).toEqual([["us1", "us", 1, "live"]]);
      expect((await rows(`SELECT "code" FROM "cfkc_receipt"`)).map((row) => row.code)).toEqual(["r-us1"]);
    });
  });

  describe("softDelete / restore", () => {
    it("trashes and revives only the dependents of the parent", async () => {
      await seedOrders();
      await conn.em.softDelete(E.Order, { region: "kr", orderNo: 1 } as any);
      expect(await lines()).toEqual([
        ["kr1", "kr", 1, "deleted"],
        ["kr2", "kr", 2, "live"],
        ["us1", "us", 1, "live"],
      ]);

      await conn.em.restore(E.Order, { region: "kr", orderNo: 1 } as any);
      expect((await lines()).map((line) => line[3])).toEqual(["live", "live", "live"]);
    });
  });

  describe("owning OneToOne", () => {
    beforeEach(async () => {
      await conn.em.query(
        `INSERT INTO "cfkc_label" ("region", "code") VALUES ('kr', 'a'), ('kr', 'b'), ('us', 'a')`,
      );
      await conn.em.save(E.Shipment, { label: { region: "kr", code: "a" } as any });
      await conn.em.save(E.Shipment, { label: { region: "kr", code: "b" } as any });
    });

    const labels = async () =>
      (await rows(`SELECT "region", "code", "deletedAt" IS NOT NULL AS gone FROM "cfkc_label" ORDER BY "region", "code"`)).map(
        (row) => `${row.region}-${row.code}${row.gone ? " (deleted)" : ""}`,
      );

    it("deletes only the target the deleted row held", async () => {
      const [first] = await rows(`SELECT "id" FROM "cfkc_shipment" WHERE "label_code" = 'a'`);
      await conn.em.delete(E.Shipment, { id: first.id });
      expect(await labels()).toEqual(["kr-b", "us-a"]);
    });

    it("trashes and revives only the target the row holds", async () => {
      const [first] = await rows(`SELECT "id" FROM "cfkc_shipment" WHERE "label_code" = 'a'`);
      await conn.em.softDelete(E.Shipment, { id: first.id });
      expect(await labels()).toEqual(["kr-a (deleted)", "kr-b", "us-a"]);

      await conn.em.restore(E.Shipment, { id: first.id });
      expect(await labels()).toEqual(["kr-a", "kr-b", "us-a"]);
    });
  });
});
