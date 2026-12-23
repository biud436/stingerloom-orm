/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: a write buffer writes the links of a `@ManyToMany` from
 * its inverse side (`mappedBy`) too, as `save()` does.
 *
 * - Adding a row to `tag.posts` or taking one out was dropped, and the flush
 *   reported success. The same held for the rows a persisted tag held.
 * - A link that both sides state is written once, whether one flush or two
 *   write it.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now().toString().slice(-7);
const tables = {
  blog: `bufminvblog_${stamp}`,
  post: `bufminvpost_${stamp}`,
  tag: `bufminvtag_${stamp}`,
  user: `bufminvuser_${stamp}`,
  postTags: `bufminvposttags_${stamp}`,
  follows: `bufminvfollows_${stamp}`,
};

describe("[Integration] SQLite: write buffer @ManyToMany inverse side", () => {
  let conn: TestConnectionResult;
  let Blog: any;
  let Post: any;
  let Tag: any;
  let User: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: true,
        logging: false,
        plugins: [bufferPlugin()],
      },
      () => {
        getScannerInstance(ColumnScanner).clear();

        @Entity({ name: tables.blog })
        class BlogEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => PostEntity, { mappedBy: "blog", cascade: true })
          posts!: any[];
        }

        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToOne(() => BlogEntity, (b) => b.posts)
          @RelationColumn({ name: "blog_id", type: "int", nullable: true })
          blog!: any;
          @ManyToMany(() => TagEntity, {
            joinTable: { name: tables.postTags, joinColumn: "post_id", inverseJoinColumn: "tag_code" },
          })
          tags!: any[];
        }

        // The application chooses a tag's key.
        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
          @ManyToMany(() => PostEntity, { mappedBy: "tags" })
          posts!: any[];
        }

        // Both sides of the relation are on one entity.
        @Entity({ name: tables.user })
        class UserEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToMany(() => UserEntity, {
            joinTable: { name: tables.follows, joinColumn: "follower_id", inverseJoinColumn: "followee_id" },
          })
          following!: any[];
          @ManyToMany(() => UserEntity, { mappedBy: "following" })
          followers!: any[];
        }

        Blog = BlogEntity;
        Post = PostEntity;
        Tag = TagEntity;
        User = UserEntity;
        return { entities: [BlogEntity, PostEntity, TagEntity, UserEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  beforeEach(async () => {
    for (const t of [tables.postTags, tables.follows, tables.post, tables.blog, tables.tag, tables.user]) {
      await conn.em.query(`DELETE FROM "${t}"`);
    }
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const tagOf = (code: string, posts?: any[]): any =>
    make(Tag, { code, name: code, ...(posts ? { posts } : {}) });
  /** The links, as "<post name>-<tag code>". */
  const links = async (): Promise<string[]> =>
    (
      (await conn.em.query(
        `SELECT p."name" || '-' || j."tag_code" AS "link" FROM "${tables.postTags}" j
         JOIN "${tables.post}" p ON p."id" = j."post_id" ORDER BY 1`,
      )) as any[]
    ).map((r) => r.link);
  /** Saves posts p1, p2, ... and tag "t", linked to the first `linked` of them. */
  const seed = async (posts: number, linked: number): Promise<any[]> => {
    const saved: any[] = [];
    for (let i = 1; i <= posts; i++) saved.push(await conn.em.save(Post, make(Post, { name: `p${i}` })));
    await conn.em.save(Tag, tagOf("t"));
    for (const post of saved.slice(0, linked)) await conn.em.attachRelation(Tag, "t", "posts", post.id);
    return saved;
  };
  const loadTag = (buf: WriteBuffer): Promise<any> =>
    buf.findOne(Tag, { where: { code: "t" }, relations: ["posts"] } as any);
  const loadPost = (buf: WriteBuffer, id: number): Promise<any> =>
    buf.findOne(Post, { where: { id }, relations: ["tags"] } as any);
  const nothing = { inserts: 0, updates: 0, deletes: 0 };

  const modes: Array<[string, Record<string, unknown>]> = [
    ["default", {}],
    ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
  ];

  describe.each(modes)("%s", (_name, options) => {
    it("links and unlinks the rows of a loaded collection", async () => {
      const [, , p3] = await seed(3, 2);
      const buf = conn.em.buffer(options);
      const tag = await loadTag(buf);
      const created = make(Post, { name: "new" });
      tag.posts = [...tag.posts.filter((p: any) => p.name !== "p1"), p3.id, created];

      // The new post and two links; one link less.
      expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 1 });

      expect(await links()).toEqual(["new-t", "p2-t", "p3-t"]);
      expect(created.version).toBe(1);
      expect(buf.tracked()).toContain(created);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("links the rows a persisted entity holds", async () => {
      const [p1] = await seed(1, 0);
      const buf = conn.em.buffer(options);
      buf.persist(tagOf("new", [make(Post, { name: "a" }), make(Post, { id: p1.id, name: "p1" })]));

      expect(await buf.flush()).toEqual({ inserts: 4, updates: 0, deletes: 0 });
      expect(await links()).toEqual(["a-new", "p1-new"]);
    });

    it("writes a link both sides state once", async () => {
      const [p1, p2] = await seed(2, 0);
      const buf = conn.em.buffer(options);
      const tag = await loadTag(buf);
      const post = await loadPost(buf, p1.id);
      const created = make(Post, { name: "new", tags: [tag] });
      post.tags.push(tag);
      tag.posts.push(post, created, p2.id);

      expect(await buf.flush()).toEqual({ inserts: 4, updates: 0, deletes: 0 });
      expect(await links()).toEqual(["new-t", "p1-t", "p2-t"]);
    });

    it("writes the links of a new row on each side once", async () => {
      const buf = conn.em.buffer(options);
      const post = make(Post, { name: "p" });
      const tag = tagOf("a", [post]);
      post.tags = [tag];
      buf.persist(post);

      expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 0 });
      expect(await links()).toEqual(["p-a"]);
    });
  });

  it("accepts the same change made to the other side in a later flush", async () => {
    const [p1] = await seed(1, 0);
    const buf = conn.em.buffer();
    const tag = await loadTag(buf);
    const post = await loadPost(buf, p1.id);

    tag.posts.push(post);
    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    post.tags.push(tag);
    expect(await buf.flush()).toEqual(nothing);
    expect(await links()).toEqual(["p1-t"]);

    post.tags = [];
    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 1 });
    tag.posts = [];
    expect(await buf.flush()).toEqual(nothing);
    expect(await links()).toEqual([]);
  });

  it("compares a collection that a lazy load filled", async () => {
    await seed(2, 2);
    const buf = conn.em.buffer();
    const tag: any = await buf.findOne(Tag, { where: { code: "t" } } as any);
    const posts = await tag.posts;
    posts.splice(posts.findIndex((p: any) => p.name === "p1"), 1);

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 1 });
    expect(await links()).toEqual(["p2-t"]);
  });

  it("writes both directions of a relation of an entity to itself", async () => {
    const buf = conn.em.buffer();
    const [a, b, c] = ["a", "b", "c"].map((name) => make(User, { name }));
    a.following = [b];
    b.followers = [a, c];
    buf.persist(a).persist(b).persist(c);

    expect(await buf.flush()).toEqual({ inserts: 5, updates: 0, deletes: 0 });

    const follows = async (): Promise<string[]> =>
      (
        (await conn.em.query(
          `SELECT f."name" || '>' || t."name" AS "link" FROM "${tables.follows}" j
           JOIN "${tables.user}" f ON f."id" = j."follower_id"
           JOIN "${tables.user}" t ON t."id" = j."followee_id" ORDER BY 1`,
        )) as any[]
      ).map((r) => r.link);
    expect(await follows()).toEqual(["a>b", "c>b"]);

    // Following someone back is a link of its own.
    b.followers = [a];
    a.following.push(c);
    const other = conn.em.buffer();
    const loaded: any = await other.findOne(User, { where: { id: a.id }, relations: ["followers"] } as any);
    loaded.followers.push(b.id);
    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 1 });
    expect(await other.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    expect(await follows()).toEqual(["a>b", "a>c", "b>a"]);
  });

  it("links nothing to a row an orphan removal deletes in the same flush", async () => {
    const buf = conn.em.buffer({ orphanRemoval: true });
    const post = make(Post, { name: "p", tags: [] });
    const blog = make(Blog, { name: "b", posts: [post] });
    const tag = tagOf("t", []);
    buf.persist(blog).persist(tag);
    await buf.flush();

    blog.posts = [];
    tag.posts.push(post);

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 1 });
    expect(await links()).toEqual([]);
  });

  it("undoes the rows it inserted when the flush fails, and repeats them on the retry", async () => {
    await seed(1, 1);
    const buf = conn.em.buffer();
    const tag = await loadTag(buf);
    const created = make(Post, { name: "new" });
    tag.posts = [created];
    buf.delete(Blog, { name: "none" } as any);
    let fail = true;
    buf.onFlushEvent("preDelete", () => {
      if (fail) throw new Error("injected");
    });

    await expect(buf.flush()).rejects.toThrow("injected");
    expect([created.id, created.version]).toEqual([undefined, undefined]);
    expect(await links()).toEqual(["p1-t"]);

    fail = false;
    expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 2 });
    expect(await links()).toEqual(["new-t"]);
  });

  it("writes no links when the buffer does not sync them", async () => {
    const [, p2] = await seed(2, 1);
    const buf = conn.em.buffer({ cascade: false });
    const tag = await loadTag(buf);
    tag.posts = [p2.id];

    expect(await buf.flush()).toEqual(nothing);
    expect(await links()).toEqual(["p1-t"]);
  });

  it("previews each link once, with the columns of its own side", async () => {
    const [p1, p2] = await seed(2, 1);
    const buf = conn.em.buffer();
    const tag = await loadTag(buf);
    const linked = await loadPost(buf, p1.id);
    const post = await loadPost(buf, p2.id);
    const created = make(Post, { name: "new", tags: [tag] });
    linked.tags = [];
    post.tags.push(tag);
    tag.posts = [post, created];

    const entries = buf.preview().filter((e) => e.entity === tables.postTags);

    expect(entries.filter((e) => e.action === "insert").map((e) => (e as any).data)).toEqual(
      expect.arrayContaining([{ post_id: p2.id, tag_code: "t" }, { tag_code: "t" }]),
    );
    expect(entries.filter((e) => e.action === "delete").map((e) => (e as any).criteria)).toEqual([
      { post_id: p1.id, tag_code: "t" },
    ]);
    expect(entries).toHaveLength(3);
    expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 1 });
  });
});
