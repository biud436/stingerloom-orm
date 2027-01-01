/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Relations that a write buffer loaded in a transaction or savepoint after a
 * flush in it, once that is rolled back: they hold none of the rows the flush
 * had inserted, and a change to them is written.
 */
import "reflect-metadata";
import {
  Column, Entity, ManyToMany, ManyToOne, OneToMany, OneToOne, PrimaryGeneratedColumn, RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["brr_post_tag", "brr_comment", "brr_cover", "brr_post", "brr_tag"];

function defineEntities() {
  @Entity({ name: "brr_tag" })
  class Tag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
  }

  @Entity({ name: "brr_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @OneToMany(() => Comment, { mappedBy: "post", cascade: true }) comments!: any;
    @OneToOne(() => Cover, { inverseSide: "post", cascade: true }) cover!: any;
    @ManyToMany(() => Tag, {
      joinTable: { name: "brr_post_tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
      cascade: true,
    })
    tags!: any;
  }

  @Entity({ name: "brr_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  @Entity({ name: "brr_cover" })
  class Cover {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) url!: string;
    @OneToOne(() => Post, { joinColumn: "post_id", inverseSide: "cover" }) post!: any;
  }

  return { Tag, Post, Comment, Cover };
}

export function defineBufferRollbackRelationsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: write buffer and relations loaded before a rollback`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    let id: number;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const comment = (text: string, post?: any) => make(E.Comment, { text, ...(post && { post }) });
    const load = (buf: any, relations?: string[]) => buf.findOne(E.Post, { where: { id }, relations });
    const texts = (comments: any[]) => comments.map((row) => row.text).sort();
    const stored = async () => texts(await em.find(E.Comment, {}));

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
      ({ id } = await em.save(E.Post, make(E.Post, { title: "a" })));
      for (const text of ["c1", "c2"]) await em.save(E.Comment, comment(text, id));
    });

    describe.each<[string, object | undefined]>([
      ["a transaction", undefined],
      ["a savepoint", { propagation: "NESTED" }],
    ])("in %s", (_what, options) => {
      /** Runs `work` in the transaction or savepoint and rolls it back, then runs `after`. */
      const undone = async (work: () => Promise<unknown>, after: () => Promise<unknown>): Promise<void> => {
        const run = async (): Promise<void> => {
          const undo = new Error("undo");
          await expect(
            em.transaction(async () => {
              await work();
              throw undo;
            }, options),
          ).rejects.toBe(undo);
          await after();
        };
        await (options ? em.transaction(run) : run());
      };

      it.each<[string, (buf: any) => Promise<unknown>]>([
        ["on its first access", async (buf) => (await load(buf)).comments],
        ["by a findOne()", (buf) => load(buf, ["comments"])],
      ])("drops the inserted row from a collection loaded %s", async (_how, read) => {
        const buf = em.buffer();
        const post = await load(buf);
        await undone(
          async () => {
            buf.persist(comment("new", post));
            await buf.flush();
            await read(buf);
            expect(texts(await post.comments)).toEqual(["c1", "c2", "new"]);
          },
          async () => {
            expect(texts(await post.comments)).toEqual(["c1", "c2"]);
            post.title = "b";
            expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
          },
        );

        expect(await stored()).toEqual(["c1", "c2"]);
      });

      it("drops it from an entity that was first read there", async () => {
        const buf = em.buffer();
        let post: any;
        await undone(
          async () => {
            buf.persist(comment("new", id));
            await buf.flush();
            post = await load(buf, ["comments"]);
          },
          async () => {
            post.title = "b";
            expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
          },
        );

        expect(texts(post.comments)).toEqual(["c1", "c2"]);
        expect(await stored()).toEqual(["c1", "c2"]);
      });

      it("keeps a row added to the collection since, and inserts it once", async () => {
        const buf = em.buffer();
        const post = await load(buf);
        await undone(
          async () => {
            buf.persist(comment("new", post));
            await buf.flush();
            (await post.comments).push(comment("added"));
            await buf.flush();
          },
          async () => {
            expect(texts(await post.comments)).toEqual(["added", "c1", "c2"]);
            expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
          },
        );

        expect(await stored()).toEqual(["added", "c1", "c2"]);
      });

      it("removes an orphan taken out of the collection afterwards", async () => {
        const buf = em.buffer({ orphanRemoval: true });
        const post = await load(buf);
        await undone(
          async () => {
            post.title = "b";
            await buf.flush();
            await post.comments;
          },
          async () => {
            post.comments = post.comments.filter((row: any) => row.text !== "c1");
            expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 1 });
          },
        );

        expect(await stored()).toEqual(["c2"]);
      });

      it("drops an inserted row from the inverse side of a one-to-one", async () => {
        const buf = em.buffer();
        const post = await load(buf);
        await undone(
          async () => {
            buf.persist(make(E.Cover, { url: "a.png", post }));
            await buf.flush();
            expect((await post.cover).url).toBe("a.png");
          },
          async () => {
            expect((await post.cover) ?? null).toBeNull();
            post.title = "b";
            expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
          },
        );

        expect(await em.count(E.Cover)).toBe(0);
      });

      it("drops an inserted row from a many-to-many collection", async () => {
        const buf = em.buffer();
        const post = await load(buf);
        await undone(
          async () => {
            const tag = make(E.Tag, { name: "new" });
            buf.persist(tag);
            await buf.flush();
            await em.query(`INSERT INTO brr_post_tag (post_id, tag_id) VALUES (${id}, ${tag.id})`);
            expect(await post.tags).toHaveLength(1);
          },
          async () => {
            expect(await post.tags).toEqual([]);
            post.title = "b";
            expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
          },
        );

        expect(await em.count(E.Tag)).toBe(0);
      });
    });
  });
}
