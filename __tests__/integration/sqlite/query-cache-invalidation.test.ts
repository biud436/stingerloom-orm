/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: which writes drop which entries of the query result cache.
 *
 * The rows a cached read can hold do not all come from a table its options
 * name, and a write does not only change the table it is called on:
 * a link lives in a join table, the database deletes a child through a
 * foreign key its parent does not declare, and a query builder reads other
 * tables in its joins and subqueries. Every case below served the old rows
 * until the TTL ran out.
 *
 * Random sequences over the same contract: query-cache-model.test.ts.
 * PostgreSQL / MySQL: ../query-cache-invalidation.test.ts.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  RelationColumn,
  sql,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";

@Entity({ name: "qci_author" })
class Author {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @OneToMany(() => Post, { mappedBy: "author" }) posts!: any[];
}

@Entity({ name: "qci_tag" })
class Tag {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity({ name: "qci_post" })
class Post {
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
  @ManyToOne(() => Author, (a: any) => a.posts, { onDelete: "CASCADE" })
  @RelationColumn({ name: "author_id", referencedColumn: "id", nullable: true })
  author!: any;
  @ManyToMany(() => Tag, {
    joinTable: { name: "qci-post-tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })
  tags!: any[];
}

/** The post does not name its comments. */
@Entity({ name: "qci_comment" })
class Comment {
  @PrimaryGeneratedColumn() id!: number;
  @Column() body!: string;
  @ManyToOne(() => Post, (p: any) => p.id, { onDelete: "CASCADE" })
  @RelationColumn({ name: "post_id", referencedColumn: "id", nullable: true })
  post!: any;
  @ManyToOne(() => Tag, (t: any) => t.id, { onDelete: "SET NULL" })
  @RelationColumn({ name: "label_id", referencedColumn: "id", nullable: true })
  label!: any;
}

const TTL = 60 * 60 * 1000;

describe("[Integration] SQLite: query result cache invalidation", () => {
  let em: any;
  let author: any;
  let post: any;
  let tag: any;

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [Author, Tag, Post, Comment] });
    em.extend(bufferPlugin());
  });

  afterAll(async () => {
    await em?.propagateShutdown({ closeConnections: true });
  });

  beforeEach(async () => {
    for (const entity of [Comment, Post, Tag, Author]) await em.clear(entity);
    author = await em.save(Author, { name: "kim" });
    post = await em.save(Post, { title: "first", author: { id: author.id } });
    tag = await em.save(Tag, { name: "orm" });
    await em.save(Comment, { body: "hi", post: { id: post.id }, label: { id: tag.id } });
    await em.queryCache.clear();
  });

  describe("links of a @ManyToMany", () => {
    const tagNames = async () =>
      (await em.findOne(Post, { where: { id: post.id }, relations: ["tags"], cache: TTL })).tags.map(
        (t: any) => t.name,
      );

    it("attachRelation() and detachRelation() drop the entries that hold the links", async () => {
      expect(await tagNames()).toEqual([]);
      await em.attachRelation(Post, post.id, "tags", tag.id);
      expect(await tagNames()).toEqual(["orm"]);
      await em.detachRelation(Post, post.id, "tags", tag.id);
      expect(await tagNames()).toEqual([]);
    });

    it("holds the invalidation of a link made in a transaction until it ends", async () => {
      expect(await tagNames()).toEqual([]);
      await em.transaction(async () => {
        await em.attachRelation(Post, post.id, "tags", tag.id);
      });
      expect(await tagNames()).toEqual(["orm"]);
    });

    it("a write buffer flush that only links drops them too", async () => {
      expect(await tagNames()).toEqual([]);
      const buf = em.buffer();
      const loaded = await buf.findOne(Post, { where: { id: post.id }, relations: ["tags"] });
      loaded.tags.push(await buf.findOne(Tag, { where: { id: tag.id } }));
      await buf.flush();
      expect(await tagNames()).toEqual(["orm"]);
    });
  });

  describe("rows the database changes through a foreign key the parent does not declare", () => {
    it("a delete drops the entries of the children ON DELETE CASCADE removes", async () => {
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(1);
      await em.delete(Post, { id: post.id });
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(0);
    });

    it("follows the cascade over more than one foreign key", async () => {
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(1);
      await em.delete(Author, { id: author.id });
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(0);
    });

    it("a delete drops the entries of the children ON DELETE SET NULL updates", async () => {
      const cached = async () =>
        (await em.createQueryBuilder(Comment, "c").select(["label_id"]).cache(TTL).getRawMany())[0].label_id;
      expect(await cached()).toBe(tag.id);
      await em.delete(Tag, { id: tag.id });
      expect(await cached()).toBeNull();
    });
  });

  describe("tables a query builder reads besides its root", () => {
    const authors = () => em.createQueryBuilder(Author, "a");
    const reads: Array<[name: string, read: () => Promise<number>]> = [
      ["innerJoinRelation()", () => authors().innerJoinRelation("posts", "p").where(sql`"p"."title" = 'new'`).cache(TTL).getCount()],
      ["whereHas()", () => authors().whereHas("posts", (q: any) => q.where("title", "new")).cache(TTL).getCount()],
      [
        "whereExistsSubquery()",
        () => authors().whereExistsSubquery(em.createQueryBuilder(Post, "p").where("title", "new")).cache(TTL).getCount(),
      ],
      [
        "a join by table name",
        () => authors().innerJoin("qci_post", "p", sql`"p"."title" = 'new'`).cache(TTL).getCount(),
      ],
      [
        "a raw subquery",
        () => authors().where(sql`EXISTS (SELECT 1 FROM QCI_POST p WHERE p.title = 'new')`).cache(TTL).getCount(),
      ],
      [
        "withCount()",
        async () =>
          Number(
            (await authors().select(["id"]).withCount("posts", "n", (q: any) => q.where("title", "new")).cache(TTL).getRawMany())[0].n,
          ),
      ],
    ];

    it.each(reads)("a write to the table drops the entry: %s", async (_name, read) => {
      expect(await read()).toBe(0);
      await em.update(Post, { id: post.id }, { title: "new" });
      expect(await read()).toBe(1);
    });

    it("finds a joined table whose name is not a plain word", async () => {
      const links = () =>
        em.createQueryBuilder(Post, "p").innerJoin("qci-post-tag", "pt", sql`"pt"."post_id" = "p"."id"`).cache(TTL).getCount();
      expect(await links()).toBe(0);
      await em.attachRelation(Post, post.id, "tags", tag.id);
      expect(await links()).toBe(1);
    });

    it("keeps the entry when a table the statement does not name is written", async () => {
      const read = () => authors().whereHas("posts").cache(TTL).getCount();
      await read();
      const { hits } = em.queryCache.stats;
      await em.save(Comment, { body: "again" });
      await read();
      expect(em.queryCache.stats.hits).toBe(hits + 1);
    });
  });

  it("does not serve one bind value the rows of another JSON writes alike", async () => {
    const below = (limit: number | null) =>
      em.createQueryBuilder(Author, "a").where(sql`"a"."id" < ${limit}`).cache(TTL).getCount();
    expect(await below(Infinity)).toBe(1);
    expect(await below(null)).toBe(0);
  });
});
