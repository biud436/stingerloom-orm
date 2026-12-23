/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A row `remove()` deleted stays deleted, although a collection or relation
 * of another entity still holds its instance: no later cascade writes it.
 * Only `persist()` brings it back. Cancelled before it ran, a removal leaves
 * nothing behind.
 */
import "reflect-metadata";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";
import {
  Column,
  Entity,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now();
const tables = {
  postTags: `bufrm_posttags_${stamp}`,
  comment: `bufrm_comment_${stamp}`,
  summary: `bufrm_summary_${stamp}`,
  tag: `bufrm_tag_${stamp}`,
  post: `bufrm_post_${stamp}`,
};

describe("[Integration] SQLite: write buffer, removed rows a relation still holds", () => {
  let conn: TestConnectionResult;
  let Post: any;
  let Tag: any;
  let Comment: any;
  let Summary: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false, plugins: [bufferPlugin()] },
      () => {
        getScannerInstance(ColumnScanner).clear();
        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => CommentEntity, { mappedBy: "post", cascade: true }) comments!: any[];
          @OneToOne(() => SummaryEntity, { inverseSide: "post", cascade: true }) summary!: any;
          @ManyToMany(() => TagEntity, {
            joinTable: { name: tables.postTags, joinColumn: "post_id", inverseJoinColumn: "tag_code" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
        }

        @Entity({ name: tables.comment })
        class CommentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => PostEntity, (p) => p.comments)
          @RelationColumn({ name: "post_id", type: "int", nullable: true })
          post!: any;
        }

        @Entity({ name: tables.summary })
        class SummaryEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToOne(() => PostEntity, { joinColumn: "post_id", inverseSide: "summary" }) post!: any;
        }

        Post = PostEntity;
        Tag = TagEntity;
        Comment = CommentEntity;
        Summary = SummaryEntity;
        return { entities: [PostEntity, TagEntity, CommentEntity, SummaryEntity] };
      },
    );
  });

  afterAll(async () => conn.cleanup());

  beforeEach(async () => {
    for (const table of Object.values(tables)) await conn.em.query(`DELETE FROM "${table}"`);
  });

  const make = (Class: any, values: Record<string, unknown>): any => Object.assign(new Class(), values);
  const count = async (table: string): Promise<number> =>
    Number(((await conn.em.query(`SELECT COUNT(*) AS "n" FROM "${table}"`)) as any[])[0].n);

  const cases: Array<[string, string, () => any, (row: any) => any]> = [
    ["@ManyToMany", "tag", () => make(Tag, { code: "x", name: "x" }), (row) => ({ tags: [row] })],
    ["@OneToMany", "comment", () => make(Comment, { name: "x" }), (row) => ({ comments: [row] })],
    ["@OneToOne", "summary", () => make(Summary, { name: "x" }), (row) => ({ summary: row })],
  ];

  describe.each([["row by row", {}], ["batched", { batchInsert: true, batchUpdate: true }]])("%s", (_how, options) => {
    it.each(cases)("does not write a removed row a %s still holds", async (_kind, name, create, hold) => {
      const table = (tables as any)[name];
      const buf = conn.em.buffer(options);
      const row = create();
      const post = make(Post, { name: "p", ...hold(row) });
      buf.persist(post);
      await buf.flush();
      buf.remove(row);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 1 });

      post.name = "q";
      expect(buf.preview()).toHaveLength(1);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await count(table)).toBe(0);
    });

    it.each(cases)("does not write a row of a %s that the same flush removes", async (_kind, name, create, hold) => {
      const buf = conn.em.buffer(options);
      const row = create();
      const post = make(Post, { name: "p", ...hold(row) });
      buf.persist(post);
      await buf.flush();
      post.name = "q";
      buf.remove(row);

      expect(buf.preview().map((e) => e.action).sort()).toEqual(["delete", "update"]);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 1 });
      expect(await count((tables as any)[name])).toBe(0);
    });

    it("neither inserts nor links a removed row put into a collection", async () => {
      const buf = conn.em.buffer(options);
      const tag = make(Tag, { code: "x", name: "x" });
      const [post, other] = [make(Post, { name: "p", tags: [tag] }), make(Post, { name: "o", tags: [] })];
      buf.persist(post).persist(other);
      await buf.flush();
      buf.remove(tag);
      await buf.flush();
      other.tags.push(tag);

      expect(buf.preview()).toEqual([]);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
      expect([await count(tables.tag), await count(tables.postTags)]).toEqual([0, 0]);
    });

    it("links the row again when the transaction that removed it rolls back", async () => {
      const buf = conn.em.buffer(options);
      const tag = make(Tag, { code: "x", name: "x" });
      buf.persist(tag);
      await buf.flush();
      await expect(
        conn.em.transaction(async () => {
          buf.remove(tag);
          await buf.flush();
          throw new Error("undo");
        }),
      ).rejects.toThrow("undo");
      expect(await count(tables.tag)).toBe(1);

      buf.persist(make(Post, { name: "p", tags: [tag] }));
      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });
      expect(await count(tables.postTags)).toBe(1);
    });

    it("keeps the children of a parent whose removal failed and was cancelled", async () => {
      const buf = conn.em.buffer(options);
      const post = make(Post, { name: "p", comments: [make(Comment, { name: "c" })] });
      buf.persist(post);
      await buf.flush();
      let fail = true;
      buf.onFlushEvent("preDelete", () => {
        if (fail) throw new Error("not now");
      });
      buf.remove(post);
      await expect(buf.flush()).rejects.toThrow("not now");
      fail = false;
      buf.persist(post);

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
      expect([await count(tables.post), await count(tables.comment)]).toEqual([1, 1]);
    });

    it.each(cases)("writes a row of a %s again after persist(), once a generated key is cleared", async (_kind, name, create, hold) => {
      const table = (tables as any)[name];
      const buf = conn.em.buffer(options);
      const row = create();
      const post = make(Post, { name: "p", ...hold(row) });
      buf.persist(post);
      await buf.flush();
      buf.remove(row);
      await buf.flush();
      if (row instanceof Tag === false) {
        // The key says the row exists: it is tracked, not inserted.
        buf.persist(row);
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
        buf.untrack(row);
        row.id = undefined;
      }
      buf.persist(row);

      expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
      expect(await count(table)).toBe(1);
      // The link went with the row, and the collection of the post did not change.
      expect(await count(tables.postTags)).toBe(0);
    });

    it("links the rows of its own collections again after persist()", async () => {
      const buf = conn.em.buffer(options);
      const post = make(Post, { name: "p", tags: [make(Tag, { code: "x", name: "x" })] });
      buf.persist(post);
      await buf.flush();
      buf.remove(post);
      await buf.flush();
      expect(await count(tables.postTags)).toBe(0);
      post.id = undefined;
      buf.persist(post);

      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });
      expect([await count(tables.tag), await count(tables.postTags)]).toEqual([1, 1]);
    });
  });
});
