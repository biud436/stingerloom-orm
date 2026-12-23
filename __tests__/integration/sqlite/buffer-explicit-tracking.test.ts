/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `DEFERRED_EXPLICIT` change tracking: a flush writes the entities that
 * `markDirty()` named, and leaves the changes of every other one for the
 * flush after its `markDirty()`.
 */
import "reflect-metadata";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";
import {
  ChangeTrackingPolicy,
  Column,
  Entity,
  FlushMode,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now();
const tables = {
  postTags: `bufex_posttags_${stamp}`,
  comment: `bufex_comment_${stamp}`,
  tag: `bufex_tag_${stamp}`,
  post: `bufex_post_${stamp}`,
};

describe("[Integration] SQLite: write buffer, explicit change tracking", () => {
  let conn: TestConnectionResult;
  let Post: any;
  let Tag: any;
  let Comment: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false, plugins: [bufferPlugin()] },
      () => {
        getScannerInstance(ColumnScanner).clear();
        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Column({ type: "int", nullable: true }) rank!: number | null;
          @OneToMany(() => CommentEntity, { mappedBy: "post", cascade: true }) comments!: any[];
          @ManyToMany(() => TagEntity, {
            joinTable: { name: tables.postTags, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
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

        Post = PostEntity;
        Tag = TagEntity;
        Comment = CommentEntity;
        return { entities: [PostEntity, TagEntity, CommentEntity] };
      },
    );
  });

  afterAll(async () => conn.cleanup());

  beforeEach(async () => {
    for (const table of Object.values(tables)) await conn.em.query(`DELETE FROM "${table}"`);
  });

  const make = (Class: any, values: Record<string, unknown>): any => Object.assign(new Class(), values);
  const names = async (table: string): Promise<string[]> =>
    ((await conn.em.query(`SELECT "name" FROM "${table}" ORDER BY "name"`)) as any[]).map((r) => r.name);
  const count = async (table: string): Promise<number> =>
    Number(((await conn.em.query(`SELECT COUNT(*) AS "n" FROM "${table}"`)) as any[])[0].n);

  /** A buffer that tracks explicitly, with the posts "a" and "b" loaded. */
  const open = async (options: Record<string, unknown> = {}): Promise<{ buf: any; a: any; b: any }> => {
    const buf: any = conn.em.buffer({ changeTracking: ChangeTrackingPolicy.DEFERRED_EXPLICIT, ...options });
    const load = async (name: string): Promise<any> => {
      const { id } = (await conn.em.save(Post, make(Post, { name }))) as any;
      return buf.findOne(Post, { where: { id }, relations: ["tags", "comments"] });
    };
    return { buf, a: await load("a"), b: await load("b") };
  };

  it.each([[{}], [{ batchInsert: true, batchUpdate: true }]])(
    "keeps the changes of an unmarked entity for the flush after markDirty() (%j)",
    async (options) => {
      const { buf, a, b } = await open(options);
      a.name = "a2";
      a.tags.push(make(Tag, { name: "t" }));
      a.comments.push(make(Comment, { name: "c" }));
      b.name = "b2";
      buf.markDirty(b);

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await names(tables.post)).toEqual(["a", "b2"]);
      buf.persist(make(Post, { name: "c" }));
      expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });

      buf.markDirty(a);
      expect(await buf.flush()).toEqual({ inserts: 3, updates: 1, deletes: 0 });
      expect(await names(tables.post)).toEqual(["a2", "b2", "c"]);
      expect([await count(tables.postTags), await count(tables.comment)]).toEqual([1, 1]);

      // Written once: a second mark finds nothing.
      buf.markDirty(a);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    },
  );

  it("keeps the other changes of an unmarked entity a bulk update writes to", async () => {
    const { buf, a, b } = await open();
    a.name = "a2";
    buf.updateMany(Post, { where: { id: a.id }, set: { rank: 7 } });
    buf.updateMany(Post, { where: { id: b.id }, set: { name: "bulk" } });
    await buf.flush();
    expect([a.rank, b.name]).toEqual([7, "bulk"]);

    buf.markDirty(a);
    buf.markDirty(b);
    expect(buf.preview().map((e: any) => e.data)).toEqual([{ name: "a2" }]);
    expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
    expect(await names(tables.post)).toEqual(["a2", "bulk"]);
  });

  it("does not flush for an unmarked entity before a query", async () => {
    const { buf, a } = await open({ flushMode: FlushMode.AUTO });
    const flush = jest.spyOn(buf, "flush");
    a.tags.push(make(Tag, { name: "t" }));

    await buf.find(Tag);
    expect(flush).not.toHaveBeenCalled();
    buf.markDirty(a);
    expect((await buf.find(Tag)).length).toBe(1);
  });
});
