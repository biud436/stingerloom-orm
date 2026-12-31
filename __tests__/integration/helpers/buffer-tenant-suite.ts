/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * One write buffer used under several tenants: every write goes to the tenant
 * whose row was read or queued, whichever tenant flush() is called in.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToMany,
  ManyToOne,
  MetadataContext,
  NonTenantEntity,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Version,
} from "../../../src";
import { FlushMode } from "../../../src/core/plugin/buffer/BufferPreview";
import type { TestConnectionResult } from "./test-connection";

export function defineTenantEntities(shared: { schema?: string } = {}) {
  @NonTenantEntity()
  @Entity({ name: "btn_region", ...shared })
  class Region {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @OneToMany(() => Author, { mappedBy: "region", cascade: true } as any) authors!: any[];
  }

  @Entity({ name: "btn_author" })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @Version() version!: number;
    @Column({ type: "int", nullable: true, name: "region_id" }) regionId!: number | null;
    @ManyToOne(() => Region, (r: any) => r.authors, { joinColumn: "region_id", nullable: true } as any) region!: any;
    @OneToMany(() => Post, { mappedBy: "author", cascade: true } as any) posts!: any[];
  }

  @Entity({ name: "btn_post" })
  class Post {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "int", nullable: true, name: "author_id" }) authorId!: number | null;
    @ManyToOne(() => Author, (a: any) => a.posts, { joinColumn: "author_id", nullable: true } as any) author!: any;
    @ManyToMany(() => Tag, {
      cascade: true,
      joinTable: { name: "btn_post_tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
    } as any)
    tags!: any[];
  }

  @Entity({ name: "btn_tag" })
  class Tag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) label!: string;
  }

  @Entity({ name: "btn_setting" })
  class Setting {
    @PrimaryColumn({ type: "varchar", length: 40 }) name!: string;
    @Column({ type: "varchar", length: 40 }) value!: string;
  }

  return { Region, Author, Post, Tag, Setting };
}

export interface TenantConnection {
  conn: TestConnectionResult;
  entities: ReturnType<typeof defineTenantEntities>;
  a: string;
  b: string;
  /** Empties every table, so each tenant's keys start at 1 where it has tables of its own. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

const FLUSHED_IN = ["the tenant of the change", "another tenant", "no tenant", "an unscoped block"] as const;

export function defineBufferTenantSuite(label: string, connect: () => Promise<TenantConnection>): void {
  describe(`[Integration] ${label}: one write buffer under several tenants`, () => {
    let db: TenantConnection;
    let em: any;
    let E: TenantConnection["entities"];
    let a: string;
    let b: string;

    const within = <T>(tenant: string, work: () => Promise<T> | T): Promise<T> =>
      Promise.resolve(MetadataContext.run(tenant, work));
    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const byName = (name: string) => ({ where: { name } });

    const flushIn = async (where: (typeof FLUSHED_IN)[number], buf: any): Promise<any> => {
      if (where === "the tenant of the change") return within(a, () => buf.flush());
      if (where === "another tenant") return within(b, () => buf.flush());
      if (where === "an unscoped block") return MetadataContext.runUnscoped(() => buf.flush());
      return buf.flush();
    };

    /** A tenant's authors, each with the titles of its posts and their tags. */
    const stored = (tenant: string) =>
      within(tenant, async () => {
        const authors = await em.find(E.Author, { relations: ["posts", "posts.tags"], orderBy: { id: "ASC" } });
        return authors.map((author: any) => [
          author.name,
          [...author.posts]
            .sort((x: any, y: any) => x.id - y.id)
            .map((post: any) => [post.title, ...post.tags.map((tag: any) => tag.label).sort()].join("+")),
        ]);
      });
    const titles = (tenant: string) =>
      within(tenant, async () => (await em.find(E.Post, { orderBy: { id: "ASC" } })).map((post: any) => post.title));

    beforeAll(async () => {
      db = await connect();
      ({ a, b, entities: E } = db);
      em = db.conn.em;
    }, 60000);

    afterAll(async () => {
      if (db) await db.close();
    }, 30000);

    beforeEach(async () => {
      await db.reset();
      for (const tenant of [a, b]) {
        await within(tenant, async () => {
          await em.save(E.Author, { name: "first", posts: [{ title: "one" }, { title: "two" }] });
          await em.save(E.Author, { name: "second", posts: [] });
          await em.save(E.Tag, { label: "tag" });
        });
      }
    });

    describe.each(FLUSHED_IN)("flushed in %s", (where) => {
      it.each([false, true])("updates the rows of each tenant (batchUpdate: %s)", async (batchUpdate) => {
        const buf = em.buffer({ batchUpdate });
        const read: any[] = [];
        for (const name of ["first", "second"]) {
          for (const tenant of [a, b]) {
            const author = await within(tenant, () => buf.findOne(E.Author, byName(name)));
            read.push([tenant, author]);
          }
        }
        for (const [tenant, author] of read) author.name += ` of ${tenant}`;

        expect(await flushIn(where, buf)).toMatchObject({ updates: 4 });

        expect((await stored(a)).map(([name]: any) => name)).toEqual([`first of ${a}`, `second of ${a}`]);
        expect((await stored(b)).map(([name]: any) => name)).toEqual([`first of ${b}`, `second of ${b}`]);
      });

      it("removes the row that was read, with its children", async () => {
        const buf = em.buffer();
        buf.remove(await within(a, () => buf.findOne(E.Author, byName("first"))));

        await flushIn(where, buf);

        expect(await stored(a)).toEqual([["second", []]]);
        expect(await titles(a)).toEqual([]);
        expect(await stored(b)).toEqual([["first", ["one", "two"]], ["second", []]]);
      });

      it.each([false, true])("inserts what was persisted, and tracks it there (batchInsert: %s)", async (batchInsert) => {
        const buf = em.buffer({ batchInsert });
        const added: any[] = [];
        for (const name of ["third", "fourth"]) {
          for (const tenant of [a, b]) {
            const post = make(E.Post, { title: `${name} of ${tenant}`, tags: [make(E.Tag, { label: "new" })] });
            const author = make(E.Author, { name, posts: [post] });
            await within(tenant, () => buf.persist(author));
            added.push(author);
          }
        }

        await flushIn(where, buf);

        for (const tenant of [a, b]) {
          expect((await stored(tenant)).slice(2)).toEqual([
            ["third", [`third of ${tenant}+new`]],
            ["fourth", [`fourth of ${tenant}+new`]],
          ]);
        }

        for (const author of added) {
          author.name += "!";
          author.posts[0].title += "!";
        }
        await flushIn(where, buf);

        for (const tenant of [a, b]) {
          expect((await stored(tenant)).slice(2)).toEqual([
            ["third!", [`third of ${tenant}!+new`]],
            ["fourth!", [`fourth of ${tenant}!+new`]],
          ]);
        }
      });

      it("writes the changes of a collection", async () => {
        const buf = em.buffer({ orphanRemoval: true });
        const [first] = await within(a, () => buf.find(E.Author, { ...byName("first"), relations: ["posts"] }));
        first.posts = [first.posts[0], make(E.Post, { title: "three" })];

        await flushIn(where, buf);

        expect(await stored(a)).toEqual([["first", ["one", "three"]], ["second", []]]);
        expect(await titles(a)).toEqual(["one", "three"]);
        expect(await stored(b)).toEqual([["first", ["one", "two"]], ["second", []]]);
      });

      it("links and unlinks the rows of a join table", async () => {
        const buf = em.buffer();
        const read = (tenant: string) =>
          within(tenant, () => buf.findOne(E.Post, { where: { title: "one" }, relations: ["tags"] }));
        const post: any = await read(a);
        post.tags = [await within(a, () => buf.findOne(E.Tag, { where: { label: "tag" } })), make(E.Tag, { label: "new" })];
        await flushIn(where, buf);

        expect((await stored(a))[0]).toEqual(["first", ["one+new+tag", "two"]]);
        expect((await stored(b))[0]).toEqual(["first", ["one", "two"]]);

        post.tags = [];
        await flushIn(where, buf);

        expect((await stored(a))[0]).toEqual(["first", ["one", "two"]]);
      });

      it("runs queued operations by criteria", async () => {
        const buf = em.buffer();
        await within(a, async () => {
          buf.save(E.Post, { title: "three" });
          buf.delete(E.Post, { title: "one" });
          buf.updateMany(E.Author, { where: { name: "first" }, set: { name: "changed" } });
          buf.deleteMany(E.Author, { name: "second" });
        });

        await flushIn(where, buf);

        expect(await titles(a)).toEqual(["two", "three"]);
        expect(await stored(a)).toEqual([["changed", ["two"]]]);
        expect(await titles(b)).toEqual(["one", "two"]);
        expect(await stored(b)).toEqual([["first", ["one", "two"]], ["second", []]]);
      });

      it("writes a persisted row whose key another tenant has", async () => {
        await within(b, () => em.save(E.Setting, { name: "theme of b", value: "dark" }));
        await within(a, () => em.save(E.Setting, { name: "theme of a", value: "dark" }));
        const buf = em.buffer();
        await within(a, () => {
          buf.persist(make(E.Setting, { name: "theme of a", value: "light" }));
          buf.persist(make(E.Setting, { name: "size of a", value: "large" }));
        });

        expect(await flushIn(where, buf)).toMatchObject({ inserts: 1, updates: 1 });

        const settings = (tenant: string) =>
          within(tenant, async () =>
            (await em.find(E.Setting, { orderBy: { name: "ASC" } })).map((s: any) => [s.name, s.value]));
        expect(await settings(a)).toEqual([["size of a", "large"], ["theme of a", "light"]]);
        expect(await settings(b)).toEqual([["theme of b", "dark"]]);
      });

      it("writes a tenant's row that a shared one holds", async () => {
        const region = await em.save(E.Region, { name: "north" });
        await within(a, async () => {
          const author = await em.findOne(E.Author, byName("first"));
          await em.save(E.Author, { id: author.id, regionId: region.id });
        });
        const buf = em.buffer();
        const read = await within(a, () => buf.findOne(E.Region, { where: { id: region.id }, relations: ["authors"] }));
        read.name = "south";
        read.authors[0].name = "changed";

        await flushIn(where, buf);

        expect((await em.findOne(E.Region, { where: { id: region.id } })).name).toBe("south");
        expect((await stored(a)).map(([name]: any) => name)).toEqual(["changed", "second"]);
        expect((await stored(b)).map(([name]: any) => name)).toEqual(["first", "second"]);
      });
    });

    it("keeps the change to a row that an operation in another tenant names", async () => {
      const buf = em.buffer();
      const kept = await within(b, () => buf.findOne(E.Post, { where: { title: "one" } }));
      const updated = await within(b, () => buf.findOne(E.Author, byName("first")));
      kept.authorId = null;
      updated.name = "mine";
      await within(a, () => {
        buf.delete(E.Post, { title: "one" });
        buf.updateMany(E.Author, { where: { name: "first" }, set: { name: "theirs" } });
      });

      await within(a, () => buf.flush());

      expect(updated.name).toBe("mine");
      expect(await stored(b)).toEqual([["mine", ["two"]], ["second", []]]);
      expect(await stored(a)).toEqual([["theirs", ["two"]], ["second", []]]);
      expect(await within(b, () => buf.findOne(E.Post, { where: { id: kept.id } }))).toBe(kept);
    });

    it("deletes an orphan although another tenant moves the row with its key", async () => {
      const buf = em.buffer({ orphanRemoval: true });
      const read = (tenant: string) =>
        within(tenant, () => buf.find(E.Author, { relations: ["posts"], orderBy: { id: "ASC" } }));
      const [firstOfA] = await read(a);
      const [firstOfB, secondOfB] = await read(b);
      firstOfA.posts = [firstOfA.posts[0]];
      const moved = firstOfB.posts[1];
      firstOfB.posts = [firstOfB.posts[0]];
      secondOfB.posts = [moved];

      await within(b, () => buf.flush());

      expect(await titles(a)).toEqual(["one"]);
      expect(await stored(b)).toEqual([["first", ["one"]], ["second", ["two"]]]);
    });

    it("keeps a removal when another tenant persists a row with that key", async () => {
      const buf = em.buffer();
      const [ofA, ofB] = [
        await within(a, () => buf.findOne(E.Post, { where: { title: "one" } })),
        await within(b, () => buf.findOne(E.Post, { where: { title: "one" } })),
      ];
      await within(a, () => buf.remove(ofA));
      await within(b, () => buf.persist(ofB));

      await within(b, () => buf.flush());

      expect(await titles(a)).toEqual(["two"]);
      expect(await titles(b)).toEqual(["one", "two"]);
    });

    it("tracks a removed row again as its own tenant's", async () => {
      const buf = em.buffer();
      const post = await within(a, () => buf.findOne(E.Post, { where: { title: "one" } }));
      buf.remove(post);
      post.title = "kept";
      await within(b, () => buf.persist(post));

      await within(b, () => buf.flush());

      expect(await titles(a)).toEqual(["kept", "two"]);
      expect(await titles(b)).toEqual(["one", "two"]);
      expect(await within(a, () => buf.findOne(E.Post, { where: { id: post.id } }))).toBe(post);
    });

    it("refreshes a row from its own tenant", async () => {
      const buf = em.buffer();
      const author = await within(a, () => buf.findOne(E.Author, { ...byName("first"), relations: ["posts"] }));
      await within(a, () => em.save(E.Author, { id: author.id, name: "stored" }));
      author.name = "unsaved";

      await within(b, () => buf.refresh(author));

      expect(author.name).toBe("stored");
      await within(b, () => buf.flush());
      expect((await stored(b))[0]).toEqual(["first", ["one", "two"]]);
    });

    it("loads the relations of a row in its own tenant, and writes what they hold there", async () => {
      await within(a, async () => {
        const post = await em.findOne(E.Post, { where: { title: "one" } });
        const tag = await em.findOne(E.Tag, { where: { label: "tag" } });
        await em.attachRelation(E.Post, post.id, "tags", tag.id);
      });
      const buf = em.buffer();
      const author = await within(a, () => buf.findOne(E.Author, byName("first")));

      const posts = await within(b, async () => author.posts);
      const tags = await within(b, async () => posts[0].tags);
      posts[0].title = "changed";
      tags[0].label = "changed";
      await within(b, () => buf.flush());

      expect((await stored(a))[0]).toEqual(["first", ["changed+changed", "two"]]);
      expect((await stored(b))[0]).toEqual(["first", ["one", "two"]]);
      expect(await within(a, () => buf.findOne(E.Post, { where: { id: posts[0].id } }))).toBe(posts[0]);
      expect(await within(a, async () => posts[0].author)).toBe(author);
    });

    it("forgets a detached row of its own tenant", async () => {
      const buf = em.buffer();
      const find = (tenant: string) => within(tenant, () => buf.findOne(E.Author, byName("first")));
      const [ofA, ofB] = [await find(a), await find(b)];

      await within(b, () => buf.detach(ofA));

      expect(await within(b, () => buf.findOne(E.Author, { where: { id: ofB.id } }))).toBe(ofB);
      expect(await within(a, () => buf.findOne(E.Author, { where: { id: ofA.id } }))).not.toBe(ofA);
    });

    it("writes the changes of one tenant before a read in another", async () => {
      const buf = em.buffer({ flushMode: FlushMode.AUTO });
      const author = await within(a, () => buf.findOne(E.Author, byName("first")));
      author.name = "changed";

      const ofB = await within(b, () => buf.find(E.Author, { orderBy: { id: "ASC" } }));

      expect(ofB.map((row: any) => row.name)).toEqual(["first", "second"]);
      expect((await stored(a))[0][0]).toBe("changed");
    });

    it("keeps each row with its tenant when a flush fails and is tried again", async () => {
      const buf = em.buffer();
      const find = (tenant: string) => within(tenant, () => buf.findOne(E.Author, byName("first")));
      const [ofA, ofB] = [await find(a), await find(b)];
      ofA.name = "changed in a";
      ofB.name = "changed in b";
      const added = make(E.Post, { title: "three" });
      await within(a, () => buf.persist(added));
      let fail = true;
      buf.onFlushEvent("postInsert", () => {
        if (fail) throw new Error("listener");
      });
      await expect(within(b, () => buf.flush())).rejects.toThrow("listener");
      fail = false;

      await within(b, () => buf.flush());

      expect((await stored(a))[0][0]).toBe("changed in a");
      expect((await stored(b))[0][0]).toBe("changed in b");
      expect(await titles(a)).toEqual(["one", "two", "three"]);
      expect(await titles(b)).toEqual(["one", "two"]);
    });

    it("keeps each row with its tenant when the savepoint of the flush is rolled back", async () => {
      const buf = em.buffer();
      const undo = new Error("undo");
      await em.transaction(async () => {
        const find = (tenant: string) => within(tenant, () => buf.findOne(E.Author, byName("first")));
        const [ofA, ofB] = [await find(a), await find(b)];
        const added = make(E.Post, { title: "three" });
        await expect(
          em.transaction(async () => {
            ofA.name = "changed in a";
            await within(a, () => buf.persist(added));
            await within(b, () => buf.flush());
            throw undo;
          }, { propagation: "NESTED" }),
        ).rejects.toBe(undo);
        expect(await within(b, () => buf.findOne(E.Author, { where: { id: ofB.id } }))).toBe(ofB);
        ofB.name = "changed in b";
        await within(a, () => buf.persist(added));
        await within(b, () => buf.flush());
      });

      expect((await stored(a))[0][0]).toBe("changed in a");
      expect((await stored(b))[0][0]).toBe("changed in b");
      expect(await titles(a)).toEqual(["one", "two", "three"]);
      expect(await titles(b)).toEqual(["one", "two"]);
    });
  });
}
