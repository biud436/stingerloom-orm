/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A tracked entity is written to the row it was loaded from: one whose
 * primary key names another row is refused, and updateMany() is the way to
 * give a row another key.
 */
import "reflect-metadata";
import {
  Column, Entity, ManyToOne, OneToMany, OrmErrorCode, PrimaryColumn, PrimaryGeneratedColumn, RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["bky_line", "bky_note", "bky_order", "bky_tag"];

function defineEntities() {
  @Entity({ name: "bky_order" })
  class Order {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @OneToMany(() => Line, { mappedBy: "order", cascade: true }) lines!: Line[];
    @OneToMany(() => Note, { mappedBy: "order", cascade: true }) notes!: Note[];
  }

  /** The order is part of the key. */
  @Entity({ name: "bky_line" })
  class Line {
    @PrimaryColumn({ name: "order_id", type: "int" }) orderId!: number;
    @PrimaryColumn({ type: "int" }) no!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Order, (order: Order) => order.lines)
    @RelationColumn({ name: "order_id" })
    order!: any;
  }

  @Entity({ name: "bky_note" })
  class Note {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Order, (order: Order) => order.notes)
    @RelationColumn({ name: "order_id", type: "int", nullable: true })
    order!: any;
  }

  @Entity({ name: "bky_tag" })
  class Tag {
    @PrimaryColumn({ type: "varchar", length: 10 }) code!: string;
    @Column({ type: "varchar", length: 40 }) label!: string;
  }

  return { Order, Line, Note, Tag };
}

const REFUSED = {
  code: OrmErrorCode.INVALID_QUERY,
  message: expect.stringContaining("The primary key of a tracked"),
};

export function defineBufferKeySuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: write buffer and a changed primary key`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    /** The ids of two stored orders. */
    let a: number;
    let b: number;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const rows = async (type: any, ...columns: string[]) =>
      (await em.find(type, { orderBy: { [columns[0]]: "ASC" } })).map((row: any) => columns.map((column) => row[column]));
    const orders = () => rows(E.Order, "id", "name");
    const tags = () => rows(E.Tag, "code", "label");
    const lines = () => rows(E.Line, "orderId", "no", "text");
    const order = (buf: any, id: number, relations: string[] = []) => buf.findOne(E.Order, { where: { id }, relations });
    const tag = (buf: any, code: string) => buf.findOne(E.Tag, { where: { code } });
    const line = (buf: any, relations: string[] = []) => buf.findOne(E.Line, { where: { orderId: a, no: 1 }, relations });

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);

    afterAll(async () => {
      if (!conn) return;
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
    });

    beforeEach(async () => {
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
      a = (await em.save(E.Order, make(E.Order, { name: "a" }))).id;
      b = (await em.save(E.Order, make(E.Order, { name: "b" }))).id;
      await em.save(E.Tag, make(E.Tag, { code: "a", label: "a" }));
      await em.save(E.Tag, make(E.Tag, { code: "b", label: "b" }));
      await em.save(E.Line, make(E.Line, { orderId: a, no: 1, text: "line" }));
    });

    describe("flush() refuses", () => {
      it.each([{ batchUpdate: false }, { batchUpdate: true }])("the key of another row (%p)", async (options) => {
        const buf = em.buffer(options);
        const first = await order(buf, a);
        const second = await order(buf, b);
        first.id = b;
        first.name = "changed";
        second.name = "second";

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);

        expect(await orders()).toEqual([[a, "a"], [b, "b"]]);
      });

      it("a key no row has", async () => {
        const buf = em.buffer();
        Object.assign(await tag(buf, "a"), { code: "c", label: "changed" });

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);

        expect(await tags()).toEqual([["a", "a"], ["b", "b"]]);
      });

      it("a changed key alone", async () => {
        const buf = em.buffer();
        (await tag(buf, "a")).code = "c";

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);
      });

      it.each([undefined, null])("a key set to %p, and names it", async (key) => {
        const buf = em.buffer();
        Object.assign(await order(buf, a), { id: key, name: "changed" });

        await expect(buf.flush()).rejects.toThrow(`was changed from {"id":${a}} to {"id":null}`);

        expect(await orders()).toEqual([[a, "a"], [b, "b"]]);
      });

      it("a relation in the key that names another row", async () => {
        const buf = em.buffer();
        const row = await line(buf, ["order"]);
        row.order = await order(buf, b);

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);

        expect(await lines()).toEqual([[a, 1, "line"]]);
      });

      it("a relation in the key that names a row the flush inserts", async () => {
        const buf = em.buffer();
        const row = await line(buf, ["order"]);
        row.order = make(E.Order, { name: "new" });
        buf.persist(row.order);

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);

        expect(await lines()).toEqual([[a, 1, "line"]]);
        expect(await orders()).toEqual([[a, "a"], [b, "b"]]);
      });

      it("a child moved to the collection of another parent in its key", async () => {
        const buf = em.buffer();
        const from = await order(buf, a, ["lines"]);
        const to = await order(buf, b, ["lines"]);
        to.lines.push(...from.lines.splice(0));

        await expect(buf.flush()).rejects.toMatchObject(REFUSED);

        expect(await lines()).toEqual([[a, 1, "line"]]);
      });
    });

    it("writes an entity again once its key is set back", async () => {
      const buf = em.buffer();
      const row = await tag(buf, "a");
      Object.assign(row, { code: "b", label: "changed" });
      await expect(buf.flush()).rejects.toMatchObject(REFUSED);

      row.code = "a";

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await tags()).toEqual([["a", "changed"], ["b", "b"]]);
    });

    it("takes another form of the same key for the key", async () => {
      const buf = em.buffer();
      Object.assign(await order(buf, a), { id: String(a), name: "changed" });

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await orders()).toEqual([[a, "changed"], [b, "b"]]);
    });

    it("does not look at a read-only entity", async () => {
      const buf = em.buffer();
      const row = await tag(buf, "a");
      buf.markReadOnly(row);
      row.code = "b";

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    });

    it("remove() refuses the key of another row", async () => {
      const buf = em.buffer();
      const row = await tag(buf, "a");
      row.code = "b";

      expect(() => buf.remove(row)).toThrow(expect.objectContaining(REFUSED));
      row.code = "a";
      buf.remove(row);
      await buf.flush();

      expect(await tags()).toEqual([["b", "b"]]);
    });

    it("refresh() refuses the key of another row, and does not read that row", async () => {
      const buf = em.buffer();
      const row = await tag(buf, "a");
      Object.assign(row, { code: "b", label: "changed" });

      await expect(buf.refresh(row)).rejects.toMatchObject(REFUSED);
      expect(row).toMatchObject({ code: "b", label: "changed" });

      row.code = "a";
      await buf.refresh(row);
      expect(row).toMatchObject({ code: "a", label: "a" });
    });

    it("refresh() takes back a relation in the key that names another row", async () => {
      const buf = em.buffer();
      const row = await line(buf, ["order"]);
      row.order = await order(buf, b);

      await buf.refresh(row);

      expect((await row.order).id).toBe(a);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    });

    describe("a copy", () => {
      it("is stored by clearing a generated key and persist()", async () => {
        const buf = em.buffer();
        const row = await order(buf, a);
        row.id = undefined;
        buf.persist(row);

        expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });

        expect(row.id).toBeGreaterThan(b);
        expect(await orders()).toEqual([[a, "a"], [b, "b"], [row.id, "a"]]);
        row.name = "copy";
        await buf.flush();
        expect(await orders()).toEqual([[a, "a"], [b, "b"], [row.id, "copy"]]);
        expect(await order(buf, a)).not.toBe(row);
      });

      it("is stored under a chosen key after detach()", async () => {
        const buf = em.buffer();
        const row = await tag(buf, "a");
        buf.detach(row);
        row.code = "c";
        buf.persist(row);

        expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
        expect(await tags()).toEqual([["a", "a"], ["b", "b"], ["c", "a"]]);
      });
    });

    describe("updateMany()", () => {
      it("gives the row of a tracked entity another key", async () => {
        const buf = em.buffer();
        const row = await tag(buf, "a");
        buf.updateMany(E.Tag, { where: { code: "a" }, set: { code: "c" } });
        await buf.flush();

        expect(row.code).toBe("c");
        expect(await tag(buf, "c")).toBe(row);
        expect(await tag(buf, "a")).toBeNull();
        row.label = "changed";
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
        expect(await tags()).toEqual([["b", "b"], ["c", "changed"]]);
      });

      it("takes the key back when the transaction is rolled back", async () => {
        const buf = em.buffer();
        const row = await tag(buf, "a");

        await expect(
          em.transaction(async () => {
            buf.updateMany(E.Tag, { where: { code: "a" }, set: { code: "c" } });
            await buf.flush();
            throw new Error("undo");
          }),
        ).rejects.toThrow("undo");

        expect(row.code).toBe("a");
        expect(await tag(buf, "a")).toBe(row);
        expect(await tag(buf, "c")).toBeNull();
        row.label = "changed";
        await buf.flush();
        expect(await tags()).toEqual([["a", "changed"], ["b", "b"]]);
      });

      it("gives a key whose row is gone to the entity it moved", async () => {
        const buf = em.buffer();
        const row = await tag(buf, "a");
        const gone = await tag(buf, "b");
        await em.query("DELETE FROM bky_tag WHERE code = 'b'");
        buf.updateMany(E.Tag, { where: { code: "a" }, set: { code: "b" } });
        await buf.flush();

        expect(await tag(buf, "b")).toBe(row);
        expect(buf.tracked()).not.toContain(gone);
      });

      it("moves a tracked entity whose key holds a loaded relation", async () => {
        const buf = em.buffer();
        const row = await line(buf, ["order"]);
        buf.updateMany(E.Line, { where: { orderId: a, no: 1 }, set: { orderId: b } });
        await buf.flush();

        row.text = "changed";
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
        expect(await lines()).toEqual([[b, 1, "changed"]]);
        expect((await row.order).id).toBe(b);
      });

      it.each([[["order"]], [[]]])("keeps the foreign key it wrote (relations %p)", async (relations) => {
        const note = await em.save(E.Note, make(E.Note, { text: "note", order: a }));
        const buf = em.buffer();
        const row = await buf.findOne(E.Note, { where: { id: note.id }, relations });
        buf.updateMany(E.Note, { where: { id: note.id }, set: { orderId: b } });
        await buf.flush();

        row.text = "changed";
        await buf.flush();

        expect(await em.query("SELECT text, order_id FROM bky_note")).toEqual([{ text: "changed", order_id: b }]);
        expect((await row.order).name).toBe("b");
      });

      it("keeps a relation changed but not marked dirty, unless it wrote that key", async () => {
        const note = await em.save(E.Note, make(E.Note, { text: "note", order: a }));
        const buf = em.buffer({ changeTracking: "DEFERRED_EXPLICIT" });
        const row = await buf.findOne(E.Note, { where: { id: note.id }, relations: ["order"] });
        const other = await order(buf, b);
        row.order = other;
        buf.updateMany(E.Note, { where: { id: note.id }, set: { text: "changed" } });
        await buf.flush();

        expect(row.order).toBe(other);
        buf.markDirty(row);
        await buf.flush();
        expect(await em.query("SELECT text, order_id FROM bky_note")).toEqual([{ text: "changed", order_id: b }]);
      });
    });
  });
}
