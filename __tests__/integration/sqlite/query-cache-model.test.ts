/**
 * SQLite In-Memory: model-based consistency check of the query result cache.
 *
 * The contract: when every write goes through the EntityManager, a cached
 * read returns what the same read returns without the cache. Seeded random
 * sequences write through each write API (entity writes, bulk writes,
 * builders, join-table links, the write buffer), inside committed and
 * rolled-back transactions too. After every write each read runs once with a
 * TTL that never expires and once without the cache, and the two results
 * must be equal. The first run fills the entry the next write has to drop.
 *
 * The relations are declared on one side only where the other side would
 * give the cache a second way to find the table: a comment names its post,
 * the post does not name its comments.
 *
 * Replay a failure with `CACHE_MODEL_SEED=<seed>`; `CACHE_MODEL_RUNS` and
 * `CACHE_MODEL_OPS` widen a run locally.
 */

import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueConstraintViolationError,
  sql,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";

const OPS_PER_RUN = Number(process.env.CACHE_MODEL_OPS ?? 25);
const SEEDS = process.env.CACHE_MODEL_SEED
  ? [Number(process.env.CACHE_MODEL_SEED)]
  : Array.from({ length: Number(process.env.CACHE_MODEL_RUNS ?? 12) }, (_, i) => i + 1);

/** mulberry32: a small seeded PRNG, so a failing run can be replayed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

@Entity({ name: "qcm_author" })
class Author {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @OneToMany(() => Post, { mappedBy: "author" }) posts!: any[];
}

/** Names its author; the author does not name it. */
@Entity({ name: "qcm_profile" })
class Profile {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @OneToOne(() => Author, { onDelete: "CASCADE" })
  @RelationColumn({ name: "author_id", referencedColumn: "id" })
  author!: any;
}

@Entity({ name: "qcm_category" })
class Category {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity({ name: "qcm_tag" })
class Tag {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity({ name: "qcm_post" })
class Post {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @ManyToOne(() => Author, (a: any) => a.posts, { onDelete: "CASCADE" })
  @RelationColumn({ name: "author_id", referencedColumn: "id", nullable: true })
  author!: any;
  @ManyToOne(() => Category, (e: any) => e.id, { onDelete: "SET NULL", eager: true })
  @RelationColumn({ name: "category_id", referencedColumn: "id", nullable: true })
  category!: any;
  @ManyToMany(() => Tag, {
    cascade: true,
    joinTable: { name: "qcm_post_tag", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })
  tags!: any[];
}

/** Names its post; the post does not name it. */
@Entity({ name: "qcm_comment" })
class Comment {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @ManyToOne(() => Post, (e: any) => e.id, { onDelete: "CASCADE" })
  @RelationColumn({ name: "post_id", referencedColumn: "id", nullable: true })
  post!: any;
}

/** Two foreign keys away from the post. */
@Entity({ name: "qcm_reaction" })
class Reaction {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @ManyToOne(() => Comment, (e: any) => e.id, { onDelete: "CASCADE" })
  @RelationColumn({ name: "comment_id", referencedColumn: "id", nullable: true })
  comment!: any;
}

@Entity({ name: "qcm_animal" })
@Inheritance({ strategy: "JOINED" })
@DiscriminatorColumn({ name: "kind", type: "varchar" })
class Animal {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity({ name: "qcm_dog" })
@DiscriminatorValue("dog")
class Dog extends Animal {
  @Column({ nullable: true }) trick!: string;
}

/** References the root of a hierarchy; the hierarchy does not name it. */
@Entity({ name: "qcm_toy" })
class Toy {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @ManyToOne(() => Animal, (e: any) => e.id, { onDelete: "CASCADE" })
  @RelationColumn({ name: "animal_id", referencedColumn: "id", nullable: true })
  animal!: any;
}

const PLAIN = [Author, Profile, Category, Tag, Post, Comment, Reaction, Dog, Toy] as any[];
const ENTITIES = [...PLAIN, Animal];

/** `false`, or a TTL no run outlives. */
type Cache = false | number;
const FOREVER = 24 * 60 * 60 * 1000;

const byId = { orderBy: { id: "ASC" } } as any;

const READS: Record<string, (em: any, cache: Cache) => Promise<unknown>> = {
  ...Object.fromEntries(
    ENTITIES.map((entity) => [
      `find ${entity.name}`,
      (em: any, cache: Cache) => em.find(entity, { ...byId, cache }),
    ]),
  ),
  "find with a nested relation tree": (em, cache) =>
    em.find(Author, { ...byId, relations: ["posts", "posts.tags"], cache }),
  "find with relations of a many-to-one": (em, cache) =>
    em.find(Reaction, { ...byId, relations: ["comment", "comment.post"], cache }),
  "find with a relation filter": (em, cache) =>
    em.find(Author, { ...byId, where: { posts: { some: { tags: { some: { name: "n1" } } } } }, cache }),
  "find with a relation count": (em, cache) =>
    em.find(Post, { ...byId, withCount: { tagCount: "tags" }, cache }),
  findAndCount: (em, cache) => em.findAndCount(Comment, { ...byId, take: 3, cache }),
  findWithCursor: (em, cache) => em.findWithCursor(Reaction, { take: 3, cache }),
  "builder getMany": (em, cache) =>
    em.createQueryBuilder(Post, "p").orderBy({ id: "ASC" }).cache(cache).getMany(),
  "builder getCount": (em, cache) =>
    em.createQueryBuilder(Comment, "c").cache(cache).getCount(),
  "builder join and select": (em, cache) =>
    em
      .createQueryBuilder(Post, "p")
      .leftJoinRelationAndSelect("author", "a")
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getMany(),
  "builder relation join": (em, cache) =>
    em
      .createQueryBuilder(Post, "p")
      .innerJoinRelation("author", "a")
      .where(sql`"a"."name" = ${"n1"}`)
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getMany(),
  "builder table join": (em, cache) =>
    em
      .createQueryBuilder(Post, "p")
      .innerJoin("qcm_post_tag", "pt", sql`"pt"."post_id" = "p"."id"`)
      .cache(cache)
      .getCount(),
  "builder whereHas": (em, cache) =>
    em
      .createQueryBuilder(Author, "a")
      .whereHas("posts", (sub: any) => sub.where("name", "n1"))
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getMany(),
  "builder withCount": (em, cache) =>
    em
      .createQueryBuilder(Author, "a")
      .select(["id"])
      .withCount("posts", "posts")
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getRawMany(),
  "builder whereInSubquery": (em, cache) =>
    em
      .createQueryBuilder(Post, "p")
      .whereInSubquery(
        "id",
        em.createQueryBuilder(Comment, "c").select(["post_id"]),
      )
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getMany(),
  "builder addSelectSubquery": (em, cache) =>
    em
      .createQueryBuilder(Author, "a")
      .select(["id"])
      .addSelectSubquery(
        em.createQueryBuilder(Toy, "t").select(["name"]).orderBy({ id: "DESC" }).limit(1),
        "latestToy",
      )
      .orderBy({ id: "ASC" })
      .cache(cache)
      .getRawMany(),
  "builder exists": (em, cache) =>
    em.createQueryBuilder(Toy, "t").where("name", "n1").cache(cache).exists(),
};

class Rollback extends Error {}

/** A write may be refused, by the unique key of `Profile.author`; the reads must hold then too. */
function ignoreExpected(error: unknown): void {
  if (!(error instanceof Rollback) && !(error instanceof UniqueConstraintViolationError)) throw error;
}

describe("[Integration] SQLite: query result cache model-based consistency", () => {
  let em: any;

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: ENTITIES });
    em.extend(bufferPlugin());
  });

  afterAll(async () => {
    await em?.propagateShutdown({ closeConnections: true });
  });

  async function expectCachedReadsFresh(context: string): Promise<void> {
    const stale: string[] = [];
    for (const [name, read] of Object.entries(READS)) {
      const cached = JSON.stringify(await read(em, FOREVER));
      const fresh = JSON.stringify(await read(em, false));
      if (cached !== fresh) stale.push(`${name}\n  cached: ${cached}\n  fresh:  ${fresh}`);
    }
    if (stale.length > 0) throw new Error(`${context}: stale reads\n${stale.join("\n")}`);
  }

  async function runSequence(seed: number): Promise<void> {
    const random = prng(seed);
    const pick = <V>(from: readonly V[]): V => from[Math.floor(random() * from.length)];
    const name = () => `n${Math.floor(random() * 4)}`;

    const idOf = async (entity: any): Promise<number | undefined> => {
      const rows = await em.find(entity, { select: ["id"] });
      return rows.length ? pick(rows as { id: number }[]).id : undefined;
    };
    const ref = async (entity: any): Promise<any> => {
      const id = await idOf(entity);
      return id === undefined ? undefined : { id };
    };
    const newRow = async (entity: any): Promise<any> => {
      const row: any = { name: name() };
      if (entity === Profile) row.author = await ref(Author);
      if (entity === Post) {
        row.author = await ref(Author);
        row.category = await ref(Category);
      }
      if (entity === Comment) row.post = await ref(Post);
      if (entity === Reaction) row.comment = await ref(Comment);
      if (entity === Toy) row.animal = await ref(Animal);
      if (entity === Dog) row.trick = name();
      for (const key of Object.keys(row)) if (row[key] === undefined) delete row[key];
      return row;
    };

    const writes: Record<string, () => Promise<unknown>> = {
      save: async () => {
        const entity = pick(PLAIN);
        return em.save(entity, await newRow(entity));
      },
      "save existing": async () => {
        const entity = pick(PLAIN);
        const id = await idOf(entity);
        return id && em.save(entity, { ...(await newRow(entity)), id });
      },
      "save with links": async () =>
        em.save(Post, { ...(await newRow(Post)), tags: [{ name: name() }] }),
      saveMany: async () => {
        const entity = pick(PLAIN);
        return em.saveMany(entity, [await newRow(entity), await newRow(entity)]);
      },
      insertMany: async () => {
        const entity = pick([Author, Category, Tag, Post, Comment, Reaction, Toy] as any[]);
        return em.insertMany(entity, [{ name: name() }]);
      },
      update: async () => {
        const entity = pick(PLAIN);
        const id = await idOf(entity);
        return id && em.update(entity, { id }, { name: name() });
      },
      updateMany: async () => {
        const entity = pick(PLAIN);
        return em.updateMany(entity, { name: name() }, { where: { name: name() } });
      },
      "builder update": async () => {
        const id = await idOf(Author);
        return id && em.createUpdateBuilder(Author, "a").set({ name: name() }).where(sql`"id" = ${id}`).execute();
      },
      "builder insert": () =>
        em.createInsertBuilder(Tag).values({ name: name() }).execute(),
      upsert: async () => {
        const id = await idOf(Category);
        return id && em.upsert(Category, { id, name: name() }, ["id"]);
      },
      delete: async () => {
        const entity = pick([...ENTITIES, Author, Post, Comment, Category, Animal] as any[]);
        const id = await idOf(entity);
        return id && em.delete(entity, { id });
      },
      deleteMany: async () => {
        const entity = pick([Author, Post, Comment, Tag] as any[]);
        const id = await idOf(entity);
        return id && em.deleteMany(entity, [id]);
      },
      attachRelation: async () => {
        const [post, tag] = [await idOf(Post), await idOf(Tag)];
        return post && tag && em.attachRelation(Post, post, "tags", tag);
      },
      detachRelation: async () => {
        const linked = (await em.find(Post, { relations: ["tags"] })).filter((p: any) => p.tags?.length);
        if (linked.length === 0) return undefined;
        const post = pick(linked as any[]);
        return em.detachRelation(Post, post.id, "tags", (pick(post.tags) as any).id);
      },
      "buffer edit": async () => {
        const buf = em.buffer();
        const [post] = await buf.find(Post, { relations: ["tags"] });
        if (!post) return undefined;
        if (random() < 0.5) post.name = name();
        else if (post.tags.length > 0) post.tags.splice(0, 1);
        else post.tags.push(Object.assign(new Tag(), { name: name() }));
        return buf.flush();
      },
      "buffer remove": async () => {
        const buf = em.buffer();
        const id = await idOf(Post);
        const post = id && (await buf.findOne(Post, { where: { id } }));
        if (!post) return undefined;
        buf.remove(post);
        return buf.flush();
      },
    };

    for (const entity of ENTITIES) await em.delete(entity, { name: { gte: "" } });
    for (const entity of [Author, Category, Tag, Post, Comment, Reaction, Dog, Toy, Profile] as any[]) {
      await em.save(entity, await newRow(entity));
      await em.save(entity, await newRow(entity)).catch(ignoreExpected);
    }
    await expectCachedReadsFresh(`seed ${seed}, start`);

    for (let op = 0; op < OPS_PER_RUN; op++) {
      const label = pick(Object.keys(writes));
      const roll = random();
      if (roll < 0.6) {
        await writes[label]().catch(ignoreExpected);
        await expectCachedReadsFresh(`seed ${seed}, op ${op}, ${label}`);
        continue;
      }
      const second = pick(Object.keys(writes));
      const commit = roll < 0.85;
      await em
        .transaction(async () => {
          await writes[label]();
          await writes[second]();
          if (!commit) throw new Rollback();
        })
        .catch(ignoreExpected);
      await expectCachedReadsFresh(
        `seed ${seed}, op ${op}, ${label} + ${second} in a ${commit ? "committed" : "rolled-back"} transaction`,
      );
    }
  }

  it("serves cached reads that equal uncached ones after every write", async () => {
    for (const seed of SEEDS) await runSequence(seed);
    expect(em.queryCache.stats.hits).toBeGreaterThan(0);
  }, 120000);
});
