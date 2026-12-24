/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Which writes drop which entries of the query result cache, on a real
 * PostgreSQL / MySQL (MariaDB): the statement a builder sends there carries
 * that dialect's quoting, and PostgreSQL returns some values as instances of
 * a driver class.
 *
 * SQLite, with every read shape: sqlite/query-cache-invalidation.test.ts.
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import {
  Column,
  Entity,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  RelationColumn,
  sql,
} from "../../src";

const TTL = 60 * 60 * 1000;

describe.each(getTestDrivers())(
  "[Integration] $label: query result cache invalidation",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    let em: any;
    let Author: any;
    let Post: any;
    let Tag: any;
    let Comment: any;
    let post: any;
    let tag: any;
    const stamp = String(Date.now()).slice(-7);
    const table = (name: string) => `qci${name}_${stamp}`;

    beforeAll(async () => {
      conn = await createTestConnection({ synchronize: true, logging: false, ...options }, () => {
        @Entity({ name: table("author") })
        class AuthorEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40 }) name!: string;
          @OneToMany(() => PostEntity, { mappedBy: "author" }) posts!: any[];
        }
        @Entity({ name: table("tag") })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40 }) name!: string;
        }
        @Entity({ name: table("post") })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40 }) title!: string;
          @ManyToOne(() => AuthorEntity, (a: any) => a.posts, { onDelete: "CASCADE" })
          @RelationColumn({ name: "author_id", referencedColumn: "id", nullable: true })
          author!: any;
          @ManyToMany(() => TagEntity, {
            joinTable: { name: table("link"), joinColumn: "post_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }
        @Entity({ name: table("comment") })
        class CommentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 40 }) body!: string;
          @ManyToOne(() => PostEntity, (p: any) => p.id, { onDelete: "CASCADE" })
          @RelationColumn({ name: "post_id", referencedColumn: "id", nullable: true })
          post!: any;
        }
        [Author, Post, Tag, Comment] = [AuthorEntity, PostEntity, TagEntity, CommentEntity];
        return { entities: [AuthorEntity, TagEntity, PostEntity, CommentEntity] };
      });
      em = conn.em;
    }, 60000);

    beforeEach(async () => {
      for (const entity of [Comment, Post, Tag, Author]) await em.clear(entity);
      const author = await em.save(Author, { name: "kim" });
      post = await em.save(Post, { title: "first", author: { id: author.id } });
      tag = await em.save(Tag, { name: "orm" });
      await em.save(Comment, { body: "hi", post: { id: post.id } });
      await em.queryCache.clear();
    });

    afterAll(async () => {
      for (const name of ["link", "comment", "post", "tag", "author"]) {
        await dropTestTable(table(name)).catch(() => undefined);
      }
      if (conn) await conn.cleanup();
    }, 30000);

    it("attachRelation() drops the entry that holds the links", async () => {
      const tags = async () =>
        (await em.findOne(Post, { where: { id: post.id }, relations: ["tags"], cache: TTL })).tags.length;
      expect(await tags()).toBe(0);
      await em.attachRelation(Post, post.id, "tags", tag.id);
      expect(await tags()).toBe(1);
    });

    it("a delete drops the entries of the children ON DELETE CASCADE removes", async () => {
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(1);
      await em.delete(Post, { id: post.id });
      expect(await em.find(Comment, { cache: TTL })).toHaveLength(0);
    });

    it("a write drops the entry of a builder that reads the table in a subquery", async () => {
      const read = () =>
        em.createQueryBuilder(Author, "a").whereHas("posts", (q: any) => q.where("title", "new")).cache(TTL).getCount();
      expect(Number(await read())).toBe(0);
      await em.update(Post, { id: post.id }, { title: "new" });
      expect(Number(await read())).toBe(1);
    });

    if (type === "postgres") {
      it("returns a value the driver builds from a class as the database read does", async () => {
        const read = async () =>
          (
            await em
              .createQueryBuilder(Author, "a")
              .addSelect(sql`INTERVAL '90 minutes'`, "span")
              .cache(TTL)
              .getRawMany()
          )[0].span;
        const first = await read();
        const second = await read();
        expect(typeof first.toPostgres).toBe("function");
        expect(second).toEqual(first);
        expect(second.toPostgres()).toBe(first.toPostgres());
      });
    }
  },
);
