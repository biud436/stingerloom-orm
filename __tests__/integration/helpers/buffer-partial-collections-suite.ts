/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A collection that a write buffer read with `where`, `take` or `skip` holds
 * some of its rows. A later read of the whole collection through the same
 * buffer completes it, unless it has changes that no flush has written.
 */
import "reflect-metadata";
import { Column, Entity, ManyToMany, ManyToOne, OneToMany, PrimaryGeneratedColumn, RelationColumn } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["bpc_post_tag", "bpc_comment", "bpc_post", "bpc_blog", "bpc_tag"];

function defineEntities() {
  @Entity({ name: "bpc_tag" })
  class Tag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
  }

  @Entity({ name: "bpc_blog" })
  class Blog {
    @PrimaryGeneratedColumn() id!: number;
    @OneToMany(() => Post, { mappedBy: "blog" }) posts!: any[];
  }

  @Entity({ name: "bpc_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @ManyToOne(() => Blog, (blog: Blog) => blog.posts)
    @RelationColumn({ name: "blog_id", type: "int", nullable: true })
    blog!: any;
    @OneToMany(() => Comment, { mappedBy: "post", cascade: true }) comments!: any[];
    @ManyToMany(() => Tag, {
      joinTable: { name: "bpc_post_tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
    })
    tags!: any[];
  }

  @Entity({ name: "bpc_comment" })
  class Comment {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @ManyToOne(() => Post, (post: Post) => post.comments)
    @RelationColumn({ name: "post_id", type: "int", nullable: true })
    post!: any;
  }

  return { Tag, Blog, Post, Comment };
}

export function defineBufferPartialCollectionsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: collections a write buffer read in part`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    let id: number;
    let blogId: number;

    const names = (rows: any[]) => rows.map((row) => row.text).sort();
    const read = (buf: any, relations: any) => buf.findOne(E.Post, { where: { id }, relations });
    const stored = async () => names(await em.find(E.Comment, {}));
    const linked = async () => names((await em.findOne(E.Post, { where: { id }, relations: ["tags"] })).tags);

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 30000);

    afterAll(async () => {
      for (const table of TABLES) await dropTestTable(table).catch(() => undefined);
      await conn?.cleanup();
    }, 15000);

    beforeEach(async () => {
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
      const tags = await em.saveMany(E.Tag, ["a", "b", "c"].map((text) => ({ text })));
      const blog = await em.save(E.Blog, {});
      blogId = blog.id;
      id = (await em.save(E.Post, { title: "post", blog })).id;
      for (const tag of tags) await em.query(`INSERT INTO bpc_post_tag (post_id, tag_id) VALUES (${id}, ${tag.id})`);
      for (const text of ["a", "b", "c"]) await em.save(E.Comment, { text, post: { id } });
    });

    describe.each(["comments", "tags"])("%s", (relation) => {
      it.each([
        ["where", { where: { text: "a" } }],
        ["take", { take: 1, orderBy: { id: "ASC" } }],
        ["skip", { skip: 2, take: 5, orderBy: { id: "ASC" } }],
      ])("read with %s holds every row after a whole read", async (_name, options) => {
        const buf = em.buffer();
        const post = await read(buf, { [relation]: options });
        const rows = post[relation];
        const [first] = rows;
        expect(rows).toHaveLength(1);

        expect(await read(buf, [relation])).toBe(post);
        expect(names(post[relation])).toEqual(["a", "b", "c"]);
        // The application may hold the array and the rows in it.
        expect(post[relation]).toBe(rows);
        expect(rows).toContain(first);
        expect(buf.dirty()).toEqual([]);
        expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
      });

      it("keeps a change that is not flushed, and is completed after the flush", async () => {
        const buf = em.buffer();
        const post = await read(buf, { [relation]: { where: { text: "a" } } });
        const Row: any = relation === "comments" ? E.Comment : E.Tag;
        const added = Object.assign(new Row(), { text: "new" });
        post[relation].push(added);
        await read(buf, [relation]);
        expect(names(post[relation])).toEqual(["a", "new"]);

        await buf.flush();
        await read(buf, [relation]);
        expect(names(post[relation])).toEqual(["a", "b", "c", "new"]);
        expect(post[relation]).toContain(added);
      });

      it("a whole collection stays as it is", async () => {
        const buf = em.buffer();
        const post = await read(buf, [relation]);
        await em.save(E.Comment, { text: "later", post: { id } });
        await read(buf, { [relation]: { where: { text: "a" } } });
        await read(buf, [relation]);
        expect(names(post[relation])).toEqual(["a", "b", "c"]);
      });

      it("another read in part leaves it as it is", async () => {
        const buf = em.buffer();
        const post = await read(buf, { [relation]: { where: { text: "a" } } });
        await read(buf, { [relation]: { where: { text: "b" } } });
        expect(names(post[relation])).toEqual(["a"]);
      });
    });

    it("a row taken out after the collection was completed is removed", async () => {
      const buf = em.buffer({ orphanRemoval: true });
      const post = await read(buf, { comments: { where: { text: "a" } }, tags: { take: 1, orderBy: { id: "ASC" } } });
      await read(buf, ["comments", "tags"]);
      post.comments.splice(post.comments.findIndex((row: any) => row.text === "b"), 1);
      post.tags.splice(post.tags.findIndex((row: any) => row.text === "b"), 1);
      await buf.flush();
      expect(await stored()).toEqual(["a", "c"]);
      expect(await linked()).toEqual(["a", "c"]);
    });

    it("completing a wrapped collection is no change", async () => {
      const buf = em.buffer();
      const post = await read(buf, { comments: { where: { text: "a" } } });
      const wrapped = buf.wrapCollection(post, "comments");
      await read(buf, ["comments"]);
      expect(names(wrapped)).toEqual(["a", "b", "c"]);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
      wrapped.push(Object.assign(new E.Comment(), { text: "new" }));
      await buf.flush();
      expect(await stored()).toEqual(["a", "b", "c", "new"]);
    });

    it("a refresh() drops the unsaved change, and the collection can be completed", async () => {
      const buf = em.buffer();
      const post = await read(buf, { comments: { where: { text: "a" } } });
      post.comments.pop();
      await read(buf, ["comments"]);
      expect(names(post.comments)).toEqual([]);
      await buf.refresh(post);
      expect(names(post.comments)).toEqual(["a"]);
      await read(buf, ["comments"]);
      expect(names(post.comments)).toEqual(["a", "b", "c"]);
    });

    it("completes a nested collection", async () => {
      const buf = em.buffer();
      const [blog] = await buf.find(E.Blog, {
        where: { id: blogId }, relations: { posts: { relations: { comments: { where: { text: "a" } } } } },
      });
      expect(names(blog.posts[0].comments)).toEqual(["a"]);
      await buf.find(E.Blog, { where: { id: blogId }, relations: ["posts.comments"] });
      expect(names(blog.posts[0].comments)).toEqual(["a", "b", "c"]);
    });

    it("keeps the completed collection when the transaction is rolled back", async () => {
      const buf = em.buffer({ orphanRemoval: true });
      const post = await read(buf, { comments: { where: { text: "a" } } });
      await em.transaction(async () => {
        post.comments.push(Object.assign(new E.Comment(), { text: "new" }));
        await buf.flush();
        await read(buf, ["comments"]);
        expect(names(post.comments)).toEqual(["a", "b", "c", "new"]);
        throw new Error("undo");
      }).catch((error: Error) => expect(error.message).toBe("undo"));

      expect(names(post.comments)).toEqual(["a", "b", "c"]);
      post.title = "changed";
      await buf.flush();
      expect(await stored()).toEqual(["a", "b", "c"]);
      post.comments = post.comments.filter((row: any) => row.text !== "b");
      await buf.flush();
      expect(await stored()).toEqual(["a", "c"]);
    });
  });
}
