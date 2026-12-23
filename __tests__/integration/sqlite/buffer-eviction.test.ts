/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `maxIdentityMapSize` evicts the least recently used entities that are
 * clean. An entity whose collection or relation was changed is not clean,
 * although its columns are; one that holds a Date or a JSON value is, although
 * its snapshot holds a copy of that value.
 */
import "reflect-metadata";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";
import {
  Column,
  Entity,
  EntityState,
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
  postTags: `bufev_posttags_${stamp}`,
  comment: `bufev_comment_${stamp}`,
  tag: `bufev_tag_${stamp}`,
  post: `bufev_post_${stamp}`,
};

describe("[Integration] SQLite: write buffer, identity map eviction", () => {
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
          @Column({ type: "datetime", nullable: true }) publishedAt!: Date | null;
          @Column({ type: "json", nullable: true }) meta!: any;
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
  const insert = async (Class: any, values: Record<string, unknown>): Promise<any> =>
    conn.em.save(Class, make(Class, values));
  const rows = async (sql: string): Promise<any[]> => (await conn.em.query(sql)) as any[];
  /** Loads three more posts: the least recently used clean entities go. */
  const loadOthers = async (buf: any): Promise<void> => {
    for (const name of ["x", "y", "z"]) {
      const { id } = await insert(Post, { name });
      await buf.findOne(Post, { where: { id } });
    }
  };

  it.each([
    ["loaded", { relations: ["tags"] }],
    ["never loaded", {}],
  ])("keeps an entity whose @ManyToMany changed (%s)", async (_how, options) => {
    const { id } = await insert(Post, { name: "p" });
    const buf = conn.em.buffer({ maxIdentityMapSize: 1 });
    const post: any = await buf.findOne(Post, { where: { id }, ...options } as any);
    post.tags = [make(Tag, { name: "a" })];

    await loadOthers(buf);
    expect(buf.getState(post)).toBe(EntityState.MANAGED);
    await buf.flush();

    expect(await rows(`SELECT "post_id" AS "id" FROM "${tables.postTags}"`)).toEqual([{ id }]);
  });

  it("keeps an entity whose @OneToMany changed", async () => {
    const { id } = await insert(Post, { name: "p" });
    const buf = conn.em.buffer({ maxIdentityMapSize: 1 });
    const post: any = await buf.findOne(Post, { where: { id }, relations: ["comments"] } as any);
    post.comments.push(make(Comment, { name: "c" }));

    await loadOthers(buf);
    await buf.flush();

    expect(await rows(`SELECT "post_id" AS "id" FROM "${tables.comment}"`)).toEqual([{ id }]);
  });

  it.each([
    ["a row that exists", true],
    ["a new row", false],
  ])("keeps an entity whose @ManyToOne was set to %s", async (_what, exists) => {
    const from = await insert(Post, { name: "from" });
    const { id } = await insert(Comment, { name: "c", post: from });
    const buf = conn.em.buffer({ maxIdentityMapSize: 1 });
    const comment: any = await buf.findOne(Comment, { where: { id } } as any);
    const to = exists ? await insert(Post, { name: "to" }) : make(Post, { name: "to" });
    comment.post = to;

    await loadOthers(buf);
    if (!exists) buf.persist(to);
    await buf.flush();

    expect(await rows(`SELECT "post_id" AS "id" FROM "${tables.comment}"`)).toEqual([{ id: to.id }]);
  });

  it.each([
    ["Date", { publishedAt: new Date("2026-01-02T03:04:05Z") }, (p: any) => p.publishedAt.setFullYear(2027)],
    ["JSON value", { meta: { tags: ["a"] } }, (p: any) => p.meta.tags.push("b")],
  ])("evicts a clean entity that holds a %s, and keeps one that changed it", async (_what, values, change) => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push((await insert(Post, { name: `p${i}`, ...values })).id);
    const buf = conn.em.buffer({ maxIdentityMapSize: 2 });
    const first: any = await buf.findOne(Post, { where: { id: ids[0] } } as any);
    change(first);
    for (const id of ids.slice(1)) await buf.findOne(Post, { where: { id } } as any);

    expect(buf.size().identityMap).toBe(2);
    expect(buf.getState(first)).toBe(EntityState.MANAGED);
    expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
  });
});
