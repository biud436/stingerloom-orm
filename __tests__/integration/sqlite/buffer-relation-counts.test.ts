/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `withCount` in a read through a write buffer: an entity that is tracked
 * already takes the place of the row just read, and gets its counts.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, OneToMany, PrimaryGeneratedColumn, RelationColumn } from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";

function defineEntities() {
  @Entity({ name: "brc_blog" })
  class Blog {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @OneToMany(() => Post, { mappedBy: "blog" }) posts!: any[];
    postCount?: number;
  }

  @Entity({ name: "brc_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @ManyToOne(() => Blog, (blog: Blog) => blog.posts)
    @RelationColumn({ name: "blog_id", type: "int", nullable: true })
    blog!: any;
    @OneToMany(() => Comment, { mappedBy: "post" }) comments!: any[];
    commentCount?: number;
  }

  @Entity({ name: "brc_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  return { Blog, Post, Comment };
}

describe("[Integration] SQLite: relation counts read through a write buffer", () => {
  let conn: TestConnectionResult;
  let em: any;
  let E: ReturnType<typeof defineEntities>;
  let buf: any;
  let id: number;
  const withCount = { commentCount: "comments" };

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      },
    );
    em = conn.em;
    em.extend(bufferPlugin());
  });

  afterAll(() => conn.cleanup());

  beforeEach(async () => {
    for (const table of ["brc_comment", "brc_post", "brc_blog"]) await em.query(`DELETE FROM ${table}`);
    const blog = await em.save(E.Blog, { name: "blog" });
    ({ id } = await em.save(E.Post, { title: "a", blog: blog.id }));
    for (const text of ["c1", "c2"]) await em.save(E.Comment, { text, post: id });
    buf = em.buffer();
  });

  const reads: Array<[string, (option: object) => Promise<any>]> = [
    ["findOne()", (option) => buf.findOne(E.Post, { where: { id }, ...option })],
    ["find()", async (option) => (await buf.find(E.Post, { where: { id }, ...option }))[0]],
    ["findOne() with a select", (option) => buf.findOne(E.Post, { where: { id }, select: ["id", "title"], ...option })],
  ];

  it.each(reads)("%s gives the count to an entity tracked before", async (_name, read) => {
    const post = await buf.findOne(E.Post, { where: { id } });

    expect(await read({ withCount })).toBe(post);

    expect(post.commentCount).toBe(2);
  });

  it.each(reads)("%s brings an older count up to date", async (_name, read) => {
    const post = await buf.findOne(E.Post, { where: { id }, withCount });
    await em.save(E.Comment, { text: "c3", post: id });

    await read({ withCount });

    expect(post.commentCount).toBe(3);
  });

  it("gives the count to a reference", async () => {
    const post = buf.getReference(E.Post, id);

    await buf.find(E.Post, { withCount });

    expect(post).toMatchObject({ title: "a", commentCount: 2 });
  });

  it.each([
    ["under a relation", { posts: { withCount } }],
    ["under a relation of a relation", { posts: { withCount, relations: { comments: true } } }],
  ])("gives the count asked for %s", async (_where, relations) => {
    const post = await buf.findOne(E.Post, { where: { id } });
    await buf.find(E.Blog, { relations: ["posts"] });

    const [blog] = await buf.find(E.Blog, { relations, withCount: { postCount: "posts" } });

    expect(blog.postCount).toBe(1);
    expect(blog.posts[0]).toBe(post);
    expect(post.commentCount).toBe(2);
  });

  it("does not make the entity dirty", async () => {
    await buf.findOne(E.Post, { where: { id } });
    await buf.findOne(E.Post, { where: { id }, withCount });

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
  });
});
