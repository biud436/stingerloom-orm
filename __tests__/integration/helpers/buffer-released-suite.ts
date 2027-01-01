/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Rows a write buffer stopped tracking by itself, after a DELETE or a bulk
 * UPDATE, while a loaded collection or relation still holds their instances:
 * a later flush of the parent neither writes them back nor fails on them.
 */
import "reflect-metadata";
import {
  Column, Entity, ManyToOne, OneToMany, OneToOne, PrimaryGeneratedColumn, RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["brl_comment", "brl_cover", "brl_post"];

function defineEntities() {
  @Entity({ name: "brl_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @OneToMany(() => Comment, { mappedBy: "post", cascade: true }) comments!: Comment[];
    @OneToOne(() => Cover, { inverseSide: "post", cascade: true }) cover!: any;
  }

  @Entity({ name: "brl_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @Column({ type: "int" }) votes!: number;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  @Entity({ name: "brl_cover" })
  class Cover {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) url!: string;
    @OneToOne(() => Post, { joinColumn: "post_id", inverseSide: "cover" }) post!: any;
  }

  return { Post, Comment, Cover };
}

export function defineBufferReleasedSuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: write buffer and rows it stopped tracking`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    let buf: any;
    /** A loaded post with the comments c1 and c2 and a cover, and another post. */
    let post: any;
    let other: any;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const comment = (text: string) => post.comments.find((row: any) => row.text === text);
    const stored = async () =>
      (await em.find(E.Comment, { relations: ["post"], orderBy: { id: "ASC" } })).map(
        (row: any) => [row.text, row.votes, row.post?.title ?? null],
      );
    /** Flushes a change of the post alone. */
    const retitle = async (title: string) => {
      post.title = title;
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
    };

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
      const { id } = await em.save(E.Post, make(E.Post, { title: "a" }));
      const { id: otherId } = await em.save(E.Post, make(E.Post, { title: "b" }));
      for (const text of ["c1", "c2"]) await em.save(E.Comment, make(E.Comment, { text, votes: 1, post: id }));
      await em.save(E.Cover, make(E.Cover, { url: "a.png", post: id }));
      buf = em.buffer();
      post = await buf.findOne(E.Post, { where: { id }, relations: ["comments", "cover"] });
      other = await buf.findOne(E.Post, { where: { id: otherId }, relations: ["comments"] });
    });

    describe("a comment deleted", () => {
      const ways: Array<[string, () => unknown]> = [
        ["by delete()", () => buf.delete(E.Comment, { id: comment("c1").id })],
        ["by deleteMany()", () => buf.deleteMany(E.Comment, { text: "c1" })],
        ["by deleteMany() with an operator", () => buf.deleteMany(E.Comment, { text: { in: ["c1"] } })],
        ["with the post it was moved to, by its relation", async () => {
          comment("c1").post = other;
          await buf.flush();
          buf.remove(other);
        }],
        ["with the post it was moved to, by the collection", async () => {
          other.comments.push(comment("c1"));
          await buf.flush();
          buf.remove(other);
        }],
      ];

      it.each(ways)("%s stays deleted when its old post is updated", async (_way, remove) => {
        const gone = comment("c1");
        await remove();
        await buf.flush();
        expect(buf.tracked()).not.toContain(gone);

        await retitle("a2");
        gone.text = "edited";
        await retitle("a3");

        expect(await stored()).toEqual([["c2", 1, "a3"]]);
      });

      it.each(ways)("%s leaves the other comment tracked", async (_way, remove) => {
        await remove();
        await buf.flush();
        comment("c2").text = "edited";

        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
        expect(await stored()).toEqual([["edited", 1, "a"]]);
      });

      it("is stored again as a new row once its key is cleared", async () => {
        const gone = comment("c1");
        buf.delete(E.Comment, { id: gone.id });
        await buf.flush();
        gone.id = undefined;
        post.title = "a2";
        await buf.flush();

        expect(await stored()).toEqual([["c2", 1, "a2"], ["c1", 1, "a2"]]);
      });

      it("is a tracked row again after a rollback", async () => {
        const kept = comment("c1");
        await expect(
          em.transaction(async () => {
            buf.deleteMany(E.Comment, { text: { in: ["c1"] } });
            await buf.flush();
            throw new Error("undo");
          }),
        ).rejects.toThrow("undo");

        kept.votes = 2;
        await buf.flush();

        expect(await stored()).toEqual([["c1", 2, "a"], ["c2", 1, "a"]]);
      });
    });

    describe("updateMany() with an operator", () => {
      it("is not undone when the post of the rows is updated", async () => {
        buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { text: "bulk", votes: 5 } });
        await buf.flush();

        await retitle("a2");

        expect(await stored()).toEqual([["bulk", 5, "a2"], ["c2", 1, "a2"]]);
      });

      it("keeps the rows with the post it moved them to", async () => {
        buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { postId: other.id } });
        await buf.flush();

        await retitle("a2");

        expect(await stored()).toEqual([["c1", 1, "b"], ["c2", 1, "a2"]]);
      });

      it("lets a cascade write only what was changed on a row since", async () => {
        const row = comment("c1");
        buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { votes: 5 } });
        await buf.flush();
        row.text = "edited";
        post.title = "a2";

        expect(await buf.flush()).toEqual({ inserts: 0, updates: 2, deletes: 0 });
        expect(await stored()).toEqual([["edited", 5, "a2"], ["c2", 1, "a2"]]);
        await retitle("a3");
      });

      it("lets a row be moved by adding it to another post", async () => {
        const row = comment("c1");
        buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { votes: 5 } });
        await buf.flush();
        other.comments.push(row);
        await buf.flush();

        expect(await stored()).toEqual([["c1", 5, "b"], ["c2", 1, "a"]]);
      });

      it("keeps the row on the inverse side of a one-to-one", async () => {
        buf.updateMany(E.Cover, { where: { url: { in: ["a.png"] } }, set: { url: "bulk.png", postId: other.id } });
        await buf.flush();

        await retitle("a2");

        const [cover] = await em.find(E.Cover, { relations: ["post"] });
        expect([cover.url, cover.post.title]).toEqual(["bulk.png", "b"]);
      });
    });

    it("does not fail on a deleted row on the inverse side of a one-to-one", async () => {
      buf.deleteMany(E.Cover, { url: "a.png" });
      await buf.flush();

      await retitle("a2");

      expect(await em.count(E.Cover)).toBe(0);
    });

    it("writes only what was changed on a row maxIdentityMapSize evicted", async () => {
      buf = em.buffer({ maxIdentityMapSize: 2 });
      post = await buf.findOne(E.Post, { where: { title: "a" }, relations: ["comments"] });
      const row = post.comments.find((c: any) => !buf.tracked().includes(c));
      expect(row).toBeDefined();
      await em.query("UPDATE brl_comment SET votes = 9");
      row.text = "edited";
      post.title = "a2";
      await buf.flush();

      expect((await stored()).map(([, votes]: any) => votes)).toEqual([9, 9]);
      expect((await stored()).map(([text]: any) => text)).toContain("edited");
    });

    it.each<[string, (row: any) => void]>([
      ["untrack()", (row) => buf.untrack(row)],
      ["detach()", (row) => buf.detach(row)],
      ["detachAll()", () => {
        buf.detachAll();
        buf.track(post);
      }],
    ])("saves a row taken out with %s as before", async (_way, takeOut) => {
      const row = comment("c1");
      buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { votes: 5 } });
      await buf.flush();
      takeOut(row);
      row.text = "edited";
      post.title = "a2";
      await buf.flush();

      expect((await stored())[0]).toEqual(["edited", 1, "a2"]);
    });

    describe("a change that a cascade wrote to such a row", () => {
      let row: any;

      beforeEach(async () => {
        row = comment("c1");
        buf.updateMany(E.Comment, { where: { text: { in: ["c1"] } }, set: { votes: 5 } });
        await buf.flush();
        row.text = "edited";
        post.title = "a2";
      });

      it.each([
        ["the transaction", undefined],
        ["a savepoint", { propagation: "NESTED" }],
      ])("is written again after %s is rolled back", async (_what, options) => {
        const undo = async () => {
          const error = new Error("undo");
          await expect(
            em.transaction(async () => {
              await buf.flush();
              throw error;
            }, options),
          ).rejects.toBe(error);
        };
        await (options ? em.transaction(undo) : undo());
        expect(await stored()).toEqual([["c1", 5, "a"], ["c2", 1, "a"]]);

        await buf.flush();

        expect(await stored()).toEqual([["edited", 5, "a2"], ["c2", 1, "a2"]]);
      });

      it("is written again after the flush failed", async () => {
        let fail = true;
        buf.onFlushEvent("preDelete", () => {
          if (fail) throw new Error("undo");
        });
        buf.delete(E.Cover, { url: "none" });
        await expect(buf.flush()).rejects.toThrow("undo");
        expect(await stored()).toEqual([["c1", 5, "a"], ["c2", 1, "a"]]);
        fail = false;

        await buf.flush();

        expect(await stored()).toEqual([["edited", 5, "a2"], ["c2", 1, "a2"]]);
      });
    });
  });
}
