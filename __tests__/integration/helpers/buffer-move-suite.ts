/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A child that its own relation points at another parent, while a loaded
 * collection of the parent it leaves still holds it: the move is written and
 * stays written, whatever else changes on the old parent.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, OneToMany, PrimaryGeneratedColumn, RelationColumn } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["bmv_comment", "bmv_post"];

function defineEntities() {
  @Entity({ name: "bmv_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @OneToMany(() => Comment, { mappedBy: "post", cascade: true }) comments!: Comment[];
  }

  @Entity({ name: "bmv_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  return { Post, Comment };
}

export function defineBufferMoveSuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: write buffer and a child that changes its parent`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    /** The ids of two stored posts; the first has the comments c1 and c2. */
    let a: number;
    let b: number;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const load = (buf: any, id: number, relations: any = ["comments"]) =>
      buf.findOne(E.Post, { where: { id }, relations });
    /** The stored comments, each with the title of its post. */
    const stored = async () =>
      (await em.find(E.Comment, { relations: ["post"], orderBy: { text: "ASC" } })).map(
        (row: any) => [row.text, row.post?.title ?? null],
      );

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
      a = (await em.save(E.Post, make(E.Post, { title: "a" }))).id;
      b = (await em.save(E.Post, make(E.Post, { title: "b" }))).id;
      for (const text of ["c1", "c2"]) await em.save(E.Comment, make(E.Comment, { text, post: a }));
    });

    const moves: Array<[string, (buf: any, child: any) => unknown, string | null]> = [
      ["by its relation", async (buf, child) => { child.post = await load(buf, b, []); }, "b"],
      ["by its foreign key", (_buf, child) => { child.postId = b; }, "b"],
      ["by a bare key", (_buf, child) => { child.post = b; }, "b"],
      ["to no parent", (_buf, child) => { child.post = null; }, null],
      ["to a new parent", (buf, child) => { buf.persist((child.post = make(E.Post, { title: "b" }))); }, "b"],
      ["by the collection of the other parent", async (buf, child) => { (await load(buf, b)).comments.push(child); }, "b"],
      ["by updateMany()", (buf, child) => { buf.updateMany(E.Comment, { where: { id: child.id }, set: { postId: b } }); }, "b"],
    ];
    // A loaded relation states the key, and the foreign key property does not.
    const loads: Array<[string, any, typeof moves]> = [
      ["not loaded", ["comments"], moves],
      ["loaded", { comments: { relations: { post: true } } }, moves.filter(([how]) => how !== "by its foreign key")],
    ];

    describe.each(loads)("with the relation of the child %s, a child moved", (_state, relations, moves) => {
      it.each(moves)("%s stays moved when the same flush updates the old parent", async (_how, move, parent) => {
        const buf = em.buffer();
        const from = await load(buf, a, relations);
        const child = from.comments.find((comment: any) => comment.text === "c1");
        await move(buf, child);
        from.title = "changed";
        await buf.flush();

        expect(await stored()).toEqual([["c1", parent], ["c2", "changed"]]);
      });

      it.each(moves)("%s stays moved when a later flush updates the old parent", async (_how, move, parent) => {
        const buf = em.buffer();
        const from = await load(buf, a, relations);
        const child = from.comments.find((comment: any) => comment.text === "c1");
        await move(buf, child);
        await buf.flush();
        from.title = "changed";
        child.text = "c1 changed";
        await buf.flush();

        expect(await stored()).toEqual([["c1 changed", parent], ["c2", "changed"]]);
        const own = await child.post;
        expect(own === b ? "b" : (own?.title ?? null)).toBe(parent);
        from.title = "again";
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      });

      it.each(moves)("%s out of the collection is no orphan, unless it has no parent", async (how, move, parent) => {
        const buf = em.buffer({ orphanRemoval: true });
        const from = await load(buf, a, relations);
        const child = from.comments.find((comment: any) => comment.text === "c1");
        await move(buf, child);
        // The flush runs an updateMany() last, after it has removed orphans.
        if (how === "by updateMany()") await buf.flush();
        from.comments = from.comments.filter((comment: any) => comment !== child);
        const removed = buf.preview().filter((entry: any) => entry.action === "delete");
        await buf.flush();

        expect(await stored()).toEqual(parent ? [["c1", parent], ["c2", "a"]] : [["c2", "a"]]);
        expect(removed).toHaveLength(parent ? 0 : 1);
      });

      it.each(moves)("%s survives the removal of the old parent", async (how, move, parent) => {
        const buf = em.buffer();
        const from = await load(buf, a, relations);
        const child = from.comments.find((comment: any) => comment.text === "c1");
        await move(buf, child);
        // The flush runs an updateMany() last, after the DELETE of the parent.
        if (how === "by updateMany()") await buf.flush();
        buf.remove(from);
        await buf.flush();

        expect(await stored()).toEqual([["c1", parent]]);
        child.text = "c1 changed";
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      });
    });

    it("deletes a moved child that is taken out of the collections of both parents", async () => {
      const buf = em.buffer({ orphanRemoval: true });
      const from = await load(buf, a);
      const to = await load(buf, b);
      const [child] = from.comments;
      to.comments.push(child);
      await buf.flush();
      from.comments = from.comments.filter((comment: any) => comment !== child);
      to.comments = [];
      expect(buf.preview().filter((entry: any) => entry.action === "delete")).toHaveLength(1);
      await buf.flush();

      expect(await stored()).toEqual([["c2", "a"]]);
    });

    it("moves a child back that is added to the collection again", async () => {
      const buf = em.buffer();
      const from = await load(buf, a);
      const to = await load(buf, b);
      const child = from.comments[0];
      to.comments.push(...from.comments.splice(0, 1));
      await buf.flush();
      from.comments.push(...to.comments.splice(0, 1));
      await buf.flush();

      expect(child.postId).toBe(a);
      expect(await stored()).toEqual([["c1", "a"], ["c2", "a"]]);
    });

    it("lets the collection a child is added to decide over its own relation", async () => {
      const buf = em.buffer();
      const from = await load(buf, a);
      const to = await load(buf, b);
      const child = make(E.Comment, { text: "c3" });
      child.post = from;
      to.comments.push(child);
      await buf.flush();

      expect(await stored()).toEqual([["c1", "a"], ["c2", "a"], ["c3", "b"]]);
    });
  });
}
