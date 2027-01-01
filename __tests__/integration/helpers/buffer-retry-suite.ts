/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A write buffer that outlives the callback of a transaction that runs again
 * after a deadlock: each attempt starts from the state the first one found,
 * so nothing is written twice and nothing is left out.
 */
import "reflect-metadata";
import {
  ChangeTrackingPolicy, Column, Entity, LockMode, ManyToMany, ManyToOne, OneToMany, PrimaryGeneratedColumn, RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["brt_post_tag", "brt_comment", "brt_post", "brt_tag"];

function defineEntities() {
  @Entity({ name: "brt_tag" })
  class Tag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
  }

  @Entity({ name: "brt_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "int" }) views!: number;
    @Column({ type: "json", nullable: true }) meta!: any;
    @OneToMany(() => Comment, { mappedBy: "post", cascade: true }) comments!: Comment[];
    @ManyToMany(() => Tag, {
      joinTable: { name: "brt_post_tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
      cascade: true,
    })
    tags!: Tag[];
  }

  @Entity({ name: "brt_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  return { Tag, Post, Comment };
}

const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });

export function defineBufferRetrySuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: write buffer in a transaction that runs again`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const post = (title: string, data: object = {}) => make(E.Post, { title, views: 10, meta: null, ...data });
    const stored = async () =>
      (await em.find(E.Post, { orderBy: { id: "ASC" } })).map((row: any) => [row.title, row.views]);
    const texts = async () => (await em.find(E.Comment, { orderBy: { id: "ASC" } })).map((row: any) => row.text);
    const links = async () => Number((await em.query("SELECT COUNT(*) AS n FROM brt_post_tag"))[0].n);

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
    });

    describe.each(["in the flush", "after the flush"])("a deadlock %s", (place) => {
      /** Runs `work` on `buf` and flushes, in a transaction whose first two attempts end in a deadlock. */
      const retried = async (buf: any, work: () => unknown): Promise<number> => {
        let attempts = 0;
        let flushing = false;
        const fail = (): void => {
          if (flushing && attempts <= 2) throw deadlock();
        };
        if (place === "in the flush") {
          for (const event of ["postInsert", "postUpdate", "postDelete"]) buf.onFlushEvent(event, fail);
        }
        await em.transaction(
          async () => {
            attempts++;
            await work();
            flushing = true;
            await buf.flush();
            if (place === "after the flush") fail();
          },
          { retryOnDeadlock: true, retryDelayMs: 1 },
        );
        return attempts;
      };

      it("applies a change once to an entity loaded in the callback", async () => {
        const { id } = await em.save(E.Post, post("a", { meta: { count: 1 } }));
        const buf = em.buffer();

        const attempts = await retried(buf, async () => {
          const loaded = await buf.findOne(E.Post, { where: { id } });
          loaded.views += 1;
          loaded.meta.count += 1;
        });

        expect(attempts).toBe(3);
        expect(await em.findOne(E.Post, { where: { id } })).toMatchObject({ views: 11, meta: { count: 2 } });
      });

      it("applies a change once to an entity the buffer held before", async () => {
        const { id } = await em.save(E.Post, post("a", { meta: { count: 1 } }));
        const buf = em.buffer();
        const held = await buf.findOne(E.Post, { where: { id } });
        held.title = "before";

        await retried(buf, async () => {
          const loaded = await buf.findOne(E.Post, { where: { id } });
          expect(loaded).toBe(held);
          loaded.views += 1;
          loaded.meta.count += 1;
        });

        expect(held).toMatchObject({ title: "before", views: 11, meta: { count: 2 } });
        expect(await em.findOne(E.Post, { where: { id } })).toMatchObject({
          title: "before", views: 11, meta: { count: 2 },
        });
        expect(buf.dirty()).toEqual([]);
      });

      it("inserts a row queued in the callback once", async () => {
        const buf = em.buffer();

        await retried(buf, () => {
          buf.persist(post("persisted"));
          buf.save(E.Post, { title: "saved", views: 10 });
        });

        expect(await stored()).toEqual([["persisted", 10], ["saved", 10]]);
        expect(buf.size()).toMatchObject({ tracked: 1, persists: 0, inserts: 0 });
      });

      it("writes what was queued before the transaction", async () => {
        const gone = await em.save(E.Post, post("gone"));
        const buf = em.buffer();
        const added = post("queued");
        buf.persist(added);
        buf.remove(await buf.findOne(E.Post, { where: { id: gone.id } }));

        await retried(buf, () => undefined);

        expect(await stored()).toEqual([["queued", 10]]);
        expect(buf.tracked()).toEqual([added]);
        expect(await em.findOne(E.Post, { where: { id: added.id } })).not.toBeNull();
      });

      it("runs bulk operations and criteria deletes of the callback once", async () => {
        await em.save(E.Post, post("a"));
        await em.save(E.Post, post("b"));
        const buf = em.buffer();

        await retried(buf, () => {
          buf.updateMany(E.Post, { where: { title: "a" }, set: { views: 20 } });
          buf.delete(E.Post, { title: "b" });
          expect(buf.size()).toMatchObject({ bulkUpdates: 1, deletes: 1 });
        });

        expect(await stored()).toEqual([["a", 20]]);
      });

      it("removes an entity that the buffer held before", async () => {
        const { id } = await em.save(E.Post, post("a"));
        const buf = em.buffer();
        const held = await buf.findOne(E.Post, { where: { id } });

        await retried(buf, async () => {
          expect(await buf.findOne(E.Post, { where: { id } })).toBe(held);
          buf.remove(held);
        });

        expect(await stored()).toEqual([]);
        expect(buf.tracked()).toEqual([]);
      });

      it("adds a child and a link once to collections loaded before", async () => {
        const tag = await em.save(E.Tag, make(E.Tag, { name: "old" }));
        const { id } = await em.save(E.Post, post("a", { comments: [make(E.Comment, { text: "old" })], tags: [tag] }));
        const buf = em.buffer();
        const held = await buf.findOne(E.Post, { where: { id }, relations: ["comments", "tags"] });
        const { comments, tags } = held;

        await retried(buf, async () => {
          const loaded = await buf.findOne(E.Post, { where: { id } });
          loaded.comments.push(make(E.Comment, { text: "new" }));
          loaded.tags.push(make(E.Tag, { name: "new" }));
        });

        expect(await texts()).toEqual(["old", "new"]);
        expect(await links()).toBe(2);
        expect(await em.count(E.Tag)).toBe(2);
        expect(held.comments).toBe(comments);
        expect(held.tags).toBe(tags);
        expect(comments).toHaveLength(2);
      });

      it("adds a child and a link once to collections loaded in the callback", async () => {
        const tag = await em.save(E.Tag, make(E.Tag, { name: "old" }));
        const { id } = await em.save(E.Post, post("a", { comments: [make(E.Comment, { text: "old" })], tags: [tag] }));
        const buf = em.buffer();
        const held = await buf.findOne(E.Post, { where: { id } });

        await retried(buf, async () => {
          const comments = await held.comments;
          comments.push(make(E.Comment, { text: "new" }));
          const tags = await held.tags;
          tags.push(make(E.Tag, { name: "new" }));
        });

        expect(await texts()).toEqual(["old", "new"]);
        expect(await links()).toBe(2);
        expect(await em.count(E.Tag)).toBe(2);
      });

      it("moves a child whose parent is loaded in the callback", async () => {
        const first = await em.save(E.Post, post("first", { comments: [make(E.Comment, { text: "moved" })] }));
        const second = await em.save(E.Post, post("second"));
        const buf = em.buffer();
        const [held] = await buf.find(E.Comment);

        await retried(buf, async () => {
          const parent = await held.post;
          expect(parent.id).toBe(first.id);
          held.post = await buf.findOne(E.Post, { where: { id: second.id } });
        });

        expect((await em.findOne(E.Comment, { where: { id: held.id }, relations: ["post"] })).post.id).toBe(second.id);
      });

      it("keeps the marks set before the transaction", async () => {
        const marked = await em.save(E.Post, post("marked"));
        const unmarked = await em.save(E.Post, post("unmarked"));
        const buf = em.buffer({ changeTracking: ChangeTrackingPolicy.DEFERRED_EXPLICIT });
        for (const { id } of [marked, unmarked]) (await buf.findOne(E.Post, { where: { id } })).views = 11;
        buf.markDirty(buf.tracked()[0]);

        await retried(buf, () => undefined);

        expect(await stored()).toEqual([["marked", 11], ["unmarked", 10]]);
      });

      it("calls a listener registered in the callback once for each row", async () => {
        const buf = em.buffer();
        let heard = 0;

        await retried(buf, () => {
          heard = 0;
          buf.onFlushEvent("preInsert", () => { heard++; });
          buf.persist(post("a"));
        });

        expect(heard).toBe(1);
      });

      it("leaves a buffer alone that the callback does not use", async () => {
        const other = em.buffer();
        const waiting = post("waiting");
        other.persist(waiting);
        const buf = em.buffer();

        await retried(buf, () => {
          buf.persist(post("a"));
          waiting.views = 12;
        });
        await other.flush();

        expect(await stored()).toEqual([["a", 10], ["waiting", 12]]);
      });
    });

    // SQLite has one connection, which holds one transaction at a time.
    if (connection().type !== "sqlite") {
      it("does not write again what a transaction of its own committed", async () => {
        const buf = em.buffer();
        let attempts = 0;
        buf.persist(post("committed"));

        await em.transaction(
          async () => {
            attempts++;
            expect(buf.size().tracked + buf.size().persists).toBe(1);
            buf.tracked();
            await em.transaction(() => buf.flush(), { propagation: "REQUIRES_NEW" });
            if (attempts === 1) throw deadlock();
          },
          { retryOnDeadlock: true, retryDelayMs: 1 },
        );

        expect(await stored()).toEqual([["committed", 10]]);
      });

      it("starts over after a transaction of its own only read through the buffer", async () => {
        const { id } = await em.save(E.Post, post("a"));
        const buf = em.buffer();
        const options = { retryOnDeadlock: true, retryDelayMs: 1 };
        let attempts = 0;

        await em.transaction(async () => {
          attempts++;
          buf.persist(post("b"));
          await em.transaction(() => buf.findOne(E.Post, { where: { id } }), { ...options, propagation: "REQUIRES_NEW" });
          (await buf.findOne(E.Post, { where: { id } })).views += 1;
          if (attempts === 1) throw deadlock();
          await buf.flush();
        }, options);

        expect(await stored()).toEqual([["a", 11], ["b", 10]]);
      });

      it("writes both sides of a real deadlock once", async () => {
        const a = await em.save(E.Post, post("a"));
        const b = await em.save(E.Post, post("b"));
        let attempts = 0;
        let ready = 0;
        let bothReady!: () => void;
        const met = new Promise<void>((resolve) => (bothReady = resolve));

        /** Adds one view to both posts, in this order, once the other writer holds a lock too. */
        const writer = (ids: number[], comment: string): Promise<void> => {
          const buf = em.buffer();
          return em.transaction(
            async () => {
              attempts++;
              for (const [i, id] of ids.entries()) {
                const loaded = await buf.findOne(E.Post, { where: { id }, lock: LockMode.PESSIMISTIC_WRITE });
                loaded.views += 1;
                if (i === 0) {
                  buf.persist(make(E.Comment, { text: comment, post: loaded }));
                  if (++ready === 2) bothReady();
                  await met;
                }
              }
              await buf.flush();
            },
            { retryOnDeadlock: true, retryDelayMs: 50 },
          );
        };

        await Promise.all([writer([a.id, b.id], "first"), writer([b.id, a.id], "second")]);

        expect(attempts).toBe(3);
        expect(await stored()).toEqual([["a", 12], ["b", 12]]);
        expect((await texts()).sort()).toEqual(["first", "second"]);
      }, 30000);
    }

    it("keeps the work of the last attempt pending when it fails as well", async () => {
      const buf = em.buffer();
      const error = deadlock();
      let fail = true;
      buf.onFlushEvent("postInsert", () => {
        if (fail) throw error;
      });

      await expect(
        em.transaction(
          async () => {
            buf.persist(post("a"));
            await buf.flush();
          },
          { retryOnDeadlock: true, maxRetries: 2, retryDelayMs: 1 },
        ),
      ).rejects.toBe(error);

      expect(buf.size().persists).toBe(1);
      fail = false;
      await buf.flush();
      expect(await stored()).toEqual([["a", 10]]);
    });
  });
}
