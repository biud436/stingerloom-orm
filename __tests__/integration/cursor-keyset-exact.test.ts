/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Keyset pages find the last row of the previous page again when JavaScript
 * holds its key less exactly than the database, on a real PostgreSQL / MySQL
 * (MariaDB), in findWithCursor(), getCursor() and em.pipe({ keyset: true }).
 *
 * A cursor made of the driver's value skipped rows or returned the same page
 * forever: a Date has no microseconds and became a UTC time that a column
 * without a time zone compares as local time, MySQL orders an ENUM by
 * position but compares it with a string alphabetically, and it rounds a
 * FLOAT when it writes it as text.
 */
import "reflect-metadata";
import { EntityManager } from "../../src/core/EntityManager";
import { rawPipelinePlugin } from "../../src/core/plugin/raw-pipeline";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  PrimaryColumn,
} from "../../src";
import {
  createTestConnection,
  dropTestTable,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const SIZES = ["small", "medium", "large"];
const ALL = [1, 2, 3, 4, 5, 6, 7];

describe.each(getTestDrivers())(
  "[Integration] $label: keyset pages by dates, enums and floats",
  ({ type, options }: TestDriverConfig) => {
    const run = String(Date.now()).slice(-7);
    const tables = { row: `kx_row_${run}`, event: `kx_ev_${run}`, shape: `kx_sh_${run}`, circle: `kx_ci_${run}`, square: `kx_sq_${run}` };
    let conn: TestConnectionResult;
    let base: EntityManager;
    let em: any;
    let Row: any;
    let Event: any;
    let Shape: any;

    beforeAll(async () => {
      conn = await createTestConnection(
        {
          synchronize: true,
          logging: false,
          // A session outside UTC, also where the tests run in UTC.
          ...(type === "mysql" ? { timezone: "+09:00" } : {}),
          ...options,
        },
        () => {
          const size = (name: string) =>
            ({ type: "enum", enumValues: SIZES, enumName: `${name}_${run}`, nullable: true }) as const;

          @Entity({ name: tables.row })
          class KeyedRow {
            @PrimaryColumn({ type: "int" }) id!: number;
            @Column({ type: "datetime" }) at!: Date;
            @Column({ type: "timestamp", nullable: true }) micro!: Date | null;
            @Column({ type: "date" }) day!: any;
            @Column(size("kx_size")) size!: string | null;
            @Column({ type: "float", nullable: true }) ratio!: number | null;
          }
          Row = KeyedRow;

          @Entity({ name: tables.event })
          class KeyedEvent {
            @PrimaryColumn({ type: "enum", enumValues: SIZES, enumName: `kx_kind_${run}` }) kind!: string;
            @PrimaryColumn({ type: "datetime" }) at!: Date;
            @Column({ type: "int" }) n!: number;
          }
          Event = KeyedEvent;

          @Entity({ name: tables.shape })
          @Inheritance({ strategy: "TABLE_PER_CLASS" })
          @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
          class KeyedShape {
            @PrimaryColumn({ type: "int" }) id!: number;
            @Column(size("kx_shape")) size!: string | null;
          }
          Shape = KeyedShape;

          @Entity({ name: tables.circle })
          @DiscriminatorValue("circle")
          class KeyedCircle extends KeyedShape {
            @Column(size("kx_finish")) finish!: string | null;
          }

          @Entity({ name: tables.square })
          @DiscriminatorValue("square")
          class KeyedSquare extends KeyedShape {
            @Column({ type: "datetime", nullable: true }) cutAt!: Date | null;
          }
          return { entities: [KeyedRow, KeyedEvent, KeyedShape, KeyedCircle, KeyedSquare] };
        },
      );
      base = conn.em;
      em = base.extend(rawPipelinePlugin());

      const q = (name: string) => em.wrap(name);
      if (type === "mysql") {
        // The ORM creates DATETIME and TIMESTAMP with milliseconds.
        await em.query(`ALTER TABLE ${q(tables.row)} MODIFY micro TIMESTAMP(6) NULL`);
        await em.query(`ALTER TABLE ${q(tables.event)} MODIFY at DATETIME(6) NOT NULL`);
      }
      const micro = (i: number) => `2026-01-01 00:00:00.1234${i}0`;
      for (const i of ALL) {
        await em.save(Row, {
          id: i,
          at: new Date(Date.UTC(2026, 0, 1, i, 0, 0, i * 7)),
          day: `2026-01-0${Math.ceil(i / 2)}`,
          size: i === 4 ? null : SIZES[i % 3],
          ratio: i === 4 ? null : Math.ceil(i / 2) + 0.1,
        });
        await em.query(
          `UPDATE ${q(tables.row)} SET micro = ${i === 4 ? "NULL" : `'${micro(i)}'`} WHERE id = ${i}`,
        );
        await em.query(
          `INSERT INTO ${q(tables.event)} (kind, at, n) VALUES ('${SIZES[i % 3]}', '${micro(i)}', ${i})`,
        );
        const [concrete, column, value] =
          i % 2
            ? [tables.circle, "finish", SIZES[Math.ceil(i / 2) % 3]]
            : [tables.square, "cutAt", `2026-01-0${i} 00:00:00`];
        await em.query(
          `INSERT INTO ${q(concrete)} (id, size, ${q(column)}) VALUES (${Math.ceil(i / 2)}, '${SIZES[i % 2]}', '${value}')`,
        );
      }
    }, 60000);

    afterAll(async () => {
      for (const table of Object.values(tables)) await dropTestTable(table);
      if (type === "postgres") {
        for (const name of ["kx_size", "kx_kind", "kx_shape", "kx_finish"]) {
          await base.query(`DROP TYPE IF EXISTS "${name}_${run}"`);
        }
      }
      await conn.cleanup();
    }, 30000);

    /** Every row the pages return, in order; fails when they do not end. */
    async function walk(next: (cursor?: string) => Promise<any>): Promise<any[]> {
      const rows: any[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 12; guard++) {
        const page = await next(cursor);
        rows.push(...page.data);
        if (!page.nextCursor) return rows;
        cursor = page.nextCursor;
      }
      throw new Error("the pages did not end");
    }

    async function drain(batches: AsyncGenerator<any[]>): Promise<any[]> {
      const rows: any[] = [];
      let guard = 0;
      for await (const batch of batches) {
        rows.push(...batch);
        if (++guard > 12) throw new Error("the pipeline did not end");
      }
      return rows;
    }

    /** The rows each keyset reader returns for one order, by reader. */
    async function readAll(
      entity: any,
      orderBy: string,
      direction: "ASC" | "DESC",
    ): Promise<Record<string, any[]>> {
      const pipe = () => em.pipe(entity, { orderBy: { [orderBy]: direction }, keyset: true, batchSize: 2 });
      return {
        findWithCursor: await walk((cursor) =>
          em.findWithCursor(entity, { take: 2, orderBy, direction, cursor }),
        ),
        getCursor: await walk((cursor) =>
          em.createQueryBuilder(entity, "r").getCursor({ take: 2, orderBy, direction, cursor }),
        ),
        "pipe().raw()": await drain(pipe().raw()),
      };
    }

    const expectOrder = async (
      entity: any,
      column: string,
      ascending: any[],
      keyOf: (row: any) => any,
    ) => {
      for (const direction of ["ASC", "DESC"] as const) {
        const want = direction === "ASC" ? ascending : [...ascending].reverse();
        for (const [reader, rows] of Object.entries(await readAll(entity, column, direction))) {
          expect({ reader, direction, rows: rows.map(keyOf) }).toEqual({ reader, direction, rows: want });
          expect(Object.keys(rows[0]).filter((key) => key.startsWith("__cursor"))).toEqual([]);
        }
      }
    };

    const id = (row: any) => row.id;

    it("pages by a datetime the ORM wrote", () => expectOrder(Row, "at", ALL, id));

    it("pages by timestamps that differ in microseconds, NULLs last ascending", () =>
      expectOrder(Row, "micro", [1, 2, 3, 5, 6, 7, 4], id));

    it("pages by a date that repeats", () => expectOrder(Row, "day", ALL, id));

    it("pages by an enum in the order the database gives it", () =>
      // small: 3, 6; medium: 1, 7; large: 2, 5; none: 4
      expectOrder(Row, "size", [3, 6, 1, 7, 2, 5, 4], id));

    it("pages by a float that repeats", () => expectOrder(Row, "ratio", [1, 2, 3, 5, 6, 7, 4], id));

    it("pages by a primary key of an enum and a datetime", () =>
      expectOrder(Event, "kind", [3, 6, 1, 4, 7, 2, 5], (row) => row.n));

    it("pages a TABLE_PER_CLASS root by an enum of every table and of one", async () => {
      const key = (row: any) => `${row.kind ?? (row.cutAt === undefined ? "circle" : "square")}${row.id}`;
      const every = ["circle1", "circle2", "circle3", "circle4", "square1", "square2", "square3"];
      for (const column of ["size", "finish", "cutAt"]) {
        for (const direction of ["ASC", "DESC"] as const) {
          for (const [reader, rows] of Object.entries(await readAll(Shape, column, direction))) {
            expect({ reader, column, direction, rows: rows.map(key).sort() }).toEqual({
              reader, column, direction, rows: every,
            });
          }
        }
      }
    });

    it("reads every row of a keyset pipeline in the driver's binary format", async () => {
      for (const column of ["id", "at", "micro", "size", "ratio"]) {
        const batches = em
          .pipe(Row, { orderBy: { [column]: "ASC" }, keyset: true, batchSize: 2 })
          .binary();
        expect({ column, rows: (await drain(batches)).length }).toEqual({ column, rows: ALL.length });
      }
    });
  },
);
