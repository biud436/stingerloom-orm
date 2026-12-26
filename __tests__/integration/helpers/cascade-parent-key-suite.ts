/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Cascaded rows that refer to their parent through a second relation.
 *
 * The generated key was written onto the parent only after the cascade, so
 * a line whose `origin` is the order it belongs to was stored without it.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection } from "./test-connection";

const TABLES = ["cpk_node", "cpk_note", "cpk_cover", "cpk_line", "cpk_rush", "cpk_order"];

export function defineCascadeParentKeySuite(label: string, options: () => object): void {
  const kinds = [
    ["increment", "SINGLE_TABLE"],
    ["increment", "JOINED"],
    ["uuid", "SINGLE_TABLE"],
    // Reads give it as a number: the key itself.
    ["bigint", "SINGLE_TABLE"],
    ["bigint", "JOINED"],
  ] as const;

  describe.each(kinds)(`[Integration/${label}] cascaded rows with a second relation to their parent, key %s, %s`, (kind, strategy) => {
    let conn: any;
    let em: any;
    let e: ReturnType<typeof declare>;

    function declare() {
      const key = () => {
        if (kind === "uuid") return PrimaryGeneratedColumn("uuid");
        const bigint = { type: "bigint", transformer: { from: (value: any) => Number(value) } };
        return PrimaryGeneratedColumn((kind === "bigint" ? bigint : {}) as any);
      };
      const cascade = ["insert", "update"];

      @Entity({ name: "cpk_order" })
      @Inheritance({ strategy })
      class Order {
        @key() id!: any;
        @Column({ type: "int", nullable: true }) n!: number;
        @OneToMany(() => Line, { mappedBy: "order", cascade } as any) lines!: any[];
        @OneToOne(() => Cover, { inverseSide: "order", cascade } as any) cover!: any;
      }
      @Entity(strategy === "JOINED" ? { name: "cpk_rush" } : undefined)
      @DiscriminatorValue("rush")
      class Rush extends Order {
        @Column({ type: "int", nullable: true }) hours!: number;
      }
      @Entity({ name: "cpk_line" })
      class Line {
        @PrimaryColumn({ type: "int" }) id!: number;
        @RelationColumn({ name: "order_id" })
        @ManyToOne(() => Order, (order: any) => order.lines, { nullable: true } as any)
        order!: any;
        @RelationColumn({ name: "origin_id" })
        @ManyToOne(() => Order, (order: any) => order.id, { nullable: true, cascade } as any)
        origin!: any;
        @OneToMany(() => Note, { mappedBy: "line", cascade } as any) notes!: any[];
      }
      @Entity({ name: "cpk_note" })
      class Note {
        @PrimaryColumn({ type: "int" }) id!: number;
        @RelationColumn({ name: "line_id" })
        @ManyToOne(() => Line, (line: any) => line.notes, { nullable: true } as any)
        line!: any;
        @RelationColumn({ name: "order_id" })
        @ManyToOne(() => Order, (order: any) => order.id, { nullable: true } as any)
        order!: any;
      }
      @Entity({ name: "cpk_cover" })
      class Cover {
        @PrimaryColumn({ type: "int" }) id!: number;
        @RelationColumn({ name: "order_id" }) @OneToOne(() => Order) order!: any;
        @RelationColumn({ name: "origin_id" })
        @ManyToOne(() => Order, (order: any) => order.id, { nullable: true } as any)
        origin!: any;
      }
      return { Order, Rush, Line, Note, Cover };
    }

    const drop = async () => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    };
    const text = (rows: any[]) =>
      rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : String(v)])));
    const lines = async () => text(await em.query("SELECT id, order_id, origin_id FROM cpk_line ORDER BY id"));

    beforeEach(async () => {
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          e = declare();
          return { entities: Object.values(e) as any[] };
        },
      );
      em = conn.em;
    });

    afterEach(async () => {
      await drop();
      await conn.cleanup();
    });

    const types = () => [e.Order, e.Rush];

    it.each([0, 1])("save() of a collection, a counterpart and their own rows, class %i", async (type) => {
      const Type = types()[type];
      const order: any = Object.assign(new Type(), { n: 1 });
      order.lines = [{ id: 1, origin: order, notes: [{ id: 1, order }] }];
      order.cover = { id: 1, origin: order };
      const saved = await em.save(Type, order);

      const id = String(saved.id);
      expect(String(order.id)).toBe(id);
      expect(await lines()).toEqual([{ id: "1", order_id: id, origin_id: id }]);
      expect(text(await em.query("SELECT line_id, order_id FROM cpk_note"))).toEqual([{ line_id: "1", order_id: id }]);
      expect(text(await em.query("SELECT order_id, origin_id FROM cpk_cover"))).toEqual([{ order_id: id, origin_id: id }]);
      expect(await em.find(e.Order)).toHaveLength(1);
    });

    // Rows of a JOINED subclass are saved one by one, so the first cannot
    // refer to the second yet.
    it.each(strategy === "JOINED" ? [0] : [0, 1])("saveMany() of rows that refer to each other's, class %i", async (type) => {
      const Type = types()[type];
      const [a, b]: any[] = [1, 2].map((n) => Object.assign(new Type(), { n }));
      a.lines = [{ id: 1, origin: b }];
      b.lines = [{ id: 2, origin: a }, { id: 3, origin: b }];
      const saved = await em.saveMany(Type, [a, b]);

      const [first, second] = saved.map((row: any) => String(row.id));
      expect(await lines()).toEqual([
        { id: "1", order_id: first, origin_id: second },
        { id: "2", order_id: second, origin_id: first },
        { id: "3", order_id: second, origin_id: second },
      ]);
      expect(await em.find(e.Order)).toHaveLength(2);
    });

    it("takes the key off the parent again when the cascade fails", async () => {
      const order: any = Object.assign(new e.Order(), { n: 1 });
      // The second line has the key of the first one's note, which is taken.
      await em.save(e.Note, { id: 7 });
      order.lines = [{ id: 1, origin: order }, { id: 2, origin: order, notes: [{ id: 7, order: { id: 999 } }] }];
      await expect(em.save(e.Order, order)).rejects.toThrow();
      expect(order.id ?? null).toBeNull();
      expect(await em.find(e.Order)).toHaveLength(0);
    });

    it("flush() of a buffer", async () => {
      em.extend(bufferPlugin());
      const buffer = em.buffer();
      const order: any = Object.assign(new e.Order(), { n: 1 });
      order.lines = [Object.assign(new e.Line(), { id: 1, origin: order })];
      buffer.save(e.Order, order);
      await buffer.flush();

      const id = String(order.id);
      expect(await lines()).toEqual([{ id: "1", order_id: id, origin_id: id }]);
      expect(await em.find(e.Order)).toHaveLength(1);
    });
  });

  describe(`[Integration/${label}] cascades and the key of the parent`, () => {
    let conn: any;
    let em: any;
    let e: any;

    async function boot(declare: () => Record<string, any>) {
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          e = declare();
          return { entities: Object.values(e) as any[] };
        },
      );
      em = conn.em;
    }

    afterEach(async () => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
      await conn.cleanup();
    });

    const cascade = ["insert", "update"];
    const column = async (sql: string) => (await em.query(sql)).map((row: any) => Number(Object.values(row)[0]));

    /** A key as an object that prints as the key itself. */
    class OrderId {
      constructor(readonly value: number) {}
      toString() {
        return String(this.value);
      }
    }
    const converted = [
      ["SINGLE_TABLE", "a number", (value: any) => Number(value) + 1000],
      ["JOINED", "a number", (value: any) => Number(value) + 1000],
      ["SINGLE_TABLE", "an object", (value: any) => new OrderId(Number(value))],
      ["JOINED", "an object", (value: any) => new OrderId(Number(value))],
    ] as const;

    describe.each(converted)("that only reads convert, %s, to %s", (strategy, _, from) => {
      beforeEach(() =>
        boot(() => {
          @Entity({ name: "cpk_order" })
          @Inheritance({ strategy })
          class Order {
            @PrimaryGeneratedColumn({ transformer: { from } } as any) id!: number;
            @OneToMany(() => Line, { mappedBy: "order", cascade } as any) lines!: any[];
          }
          @Entity(strategy === "JOINED" ? { name: "cpk_rush" } : undefined)
          @DiscriminatorValue("rush")
          class Rush extends Order {
            @Column({ type: "int", nullable: true }) hours!: number;
          }
          @Entity({ name: "cpk_line" })
          class Line {
            @PrimaryColumn({ type: "int" }) id!: number;
            @RelationColumn({ name: "order_id" })
            @ManyToOne(() => Order, (order: any) => order.lines, { nullable: true } as any)
            order!: any;
          }
          return { Order, Rush, Line };
        }),
      );

      const withLine = (Type: any, id: number) => {
        const order: any = new Type();
        order.lines = [{ id, order }];
        return order;
      };

      it.each(["Order", "Rush"])("save() of %s stores the key itself in a line that holds the order", async (type) => {
        const order = withLine(e[type], 1);
        const saved = await em.save(e[type], order);
        const [id] = await column("SELECT id FROM cpk_order");
        expect([saved.id, order.id]).toEqual([from(id), from(id)]);
        expect(await column("SELECT order_id FROM cpk_line")).toEqual([id]);
      });

      it.each(["Order", "Rush"])("saveMany() of %s does too", async (type) => {
        const orders = [withLine(e[type], 1), withLine(e[type], 2)];
        await em.saveMany(e[type], orders);
        const ids = await column("SELECT id FROM cpk_order ORDER BY id");
        expect(orders.map((order) => order.id)).toEqual(ids.map(from));
        expect(await column("SELECT order_id FROM cpk_line ORDER BY id")).toEqual(ids);
      });
    });

    it("leaves the other items of a saveMany() alone", async () => {
      await boot(() => {
        @Entity({ name: "cpk_order" })
        class Order {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int" }) n!: number;
          @Version() version!: number;
          @OneToMany(() => Line, { mappedBy: "order", cascade } as any) lines!: any[];
        }
        @Entity({ name: "cpk_line" })
        class Line {
          @PrimaryColumn({ type: "int" }) id!: number;
          @RelationColumn({ name: "order_id" })
          @ManyToOne(() => Order, (order: any) => order.lines, { nullable: true } as any)
          order!: any;
          @RelationColumn({ name: "origin_id" })
          @ManyToOne(() => Order, (order: any) => order.id, { nullable: true, cascade } as any)
          origin!: any;
        }
        return { Order, Line };
      });
      const [a, b]: any[] = [{ n: 1 }, { n: 2 }];
      a.lines = [{ id: 1, origin: b }, { id: 2, origin: b }];
      const saved = await em.saveMany(e.Order, [a, b]);
      expect(await column("SELECT origin_id FROM cpk_line ORDER BY id")).toEqual([saved[1].id, saved[1].id]);
      expect(await column("SELECT version FROM cpk_order ORDER BY id")).toEqual([1, 1]);
      expect(await em.save(e.Order, { ...saved[1], n: 3 })).toMatchObject({ n: 3, version: 2 });
      expect(await em.find(e.Order)).toHaveLength(2);
    });

    it.each([
      ["save", false],
      ["saveMany", false],
      ["save", true],
      ["saveMany", true],
    ])("gives a line the value the database filled in its parent, %s(), join column declared: %s", async (method, declared) => {
      const keyColumn: PropertyDecorator = declared
        ? Column({ type: "varchar", length: 20, name: "origin_code", nullable: true })
        : () => {};
      await boot(() => {
        @Entity({ name: "cpk_order" })
        class Order {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20, default: "standard" } as any) code!: string;
          @OneToMany(() => Line, { mappedBy: "order", cascade } as any) lines!: any[];
        }
        @Entity({ name: "cpk_line" })
        class Line {
          @PrimaryColumn({ type: "int" }) id!: number;
          @RelationColumn({ name: "order_id" })
          @ManyToOne(() => Order, (order: any) => order.lines, { nullable: true } as any)
          order!: any;
          @RelationColumn({ name: "origin_code", type: "varchar", referencedColumn: "code" })
          @ManyToOne(() => Order, (order: any) => order.id, {
            nullable: true,
            cascade,
            createForeignKeyConstraints: false,
          } as any)
          origin!: any;
          @keyColumn code!: string;
        }
        return { Order, Line };
      });
      const [a, b]: any[] = [{}, {}];
      a.lines = [{ id: 1, origin: b }];
      await (method === "save" ? em.save(e.Order, a) : em.saveMany(e.Order, [a, b]));
      expect(await em.query("SELECT origin_code FROM cpk_line")).toMatchObject([{ origin_code: "standard" }]);
      if (declared) {
        expect(a.lines[0].code).toBe("standard");
        expect(a.lines[0]).not.toHaveProperty("originId");
      }
      expect(await em.find(e.Order)).toHaveLength(2);
    });

    it("stores a child once that is an item of the same saveMany()", async () => {
      await boot(() => {
        @Entity({ name: "cpk_node" })
        class Node {
          @PrimaryGeneratedColumn() id!: number;
          @RelationColumn({ name: "parent_id" })
          @ManyToOne(() => Node, (node: any) => node.children, { nullable: true } as any)
          parent!: any;
          @OneToMany(() => Node, { mappedBy: "parent", cascade } as any) children!: any[];
        }
        return { Node };
      });
      const child: any = {};
      const parent: any = { children: [child] };
      await em.saveMany(e.Node, [parent, child]);
      expect(await column("SELECT id FROM cpk_node ORDER BY id")).toEqual([parent.id, child.id]);
      expect(await column(`SELECT parent_id FROM cpk_node WHERE id = ${child.id}`)).toEqual([parent.id]);
    });
  });
}
