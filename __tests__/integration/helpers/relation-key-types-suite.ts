/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Every relation loader, for each form a key can take on an entity. The
 * loaders match related rows to their parents in memory, and a driver may
 * give a key in another form than the entity holds it: PostgreSQL gives a
 * bigint as a string, so relations of an entity with a bigint key were read
 * as empty, without an error.
 */
import "reflect-metadata";
import {
  bufferPlugin,
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import type { ColumnOption } from "../../../src/decorators/Column";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { createTestConnection } from "./test-connection";

const POST = "rkt_post";
const COMMENT = "rkt_comment";
const COVER = "rkt_cover";
const TAG = "rkt_tag";
const POST_TAG = "rkt_post_tag";
const OWNER = "rkt_owner";
const ITEM = "rkt_item";
const SPECIAL_OWNER = "rkt_special_owner";
const TABLES = [POST_TAG, COVER, COMMENT, TAG, POST, ITEM, SPECIAL_OWNER, OWNER];

/** Post with comments, tags and a cover; `declared` adds a @Column for the comments' key. */
function define(key: ColumnOption, declared: boolean) {
  const primary = (target: any) => PrimaryColumn(key)(target.prototype, "id");
  class Tag {
    id!: any;
  }
  primary(Tag);
  Entity({ name: TAG })(Tag);

  class Post {
    id!: any;
    comments!: any[];
    tags!: Tag[];
    cover!: any;
  }
  primary(Post);
  OneToMany(() => Comment, { mappedBy: "post" })(Post.prototype, "comments");
  ManyToMany(() => Tag, {
    joinTable: { name: POST_TAG, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })(Post.prototype, "tags");
  OneToOne(() => Cover, { inverseSide: "post" })(Post.prototype, "cover");
  Entity({ name: POST })(Post);

  class Comment {
    id!: any;
    postId!: any;
    post!: Post;
  }
  primary(Comment);
  if (declared) Column({ ...key, name: "post_id" })(Comment.prototype, "postId");
  ManyToOne(() => Post, (post: any) => post.comments)(Comment.prototype, "post");
  RelationColumn({ name: "post_id" })(Comment.prototype, "post");
  Entity({ name: COMMENT })(Comment);

  class Cover {
    id!: any;
    post!: Post;
  }
  primary(Cover);
  OneToOne(() => Post, { joinColumn: "post_id" })(Cover.prototype, "post");
  Entity({ name: COVER })(Cover);
  return { Post, Comment, Cover, Tag };
}
type Fixture = ReturnType<typeof define>;


/**
 * Owner and its items, joined by a key the database generates or the test
 * states. `foreignKey` declares the items' column when it differs from the
 * key's. Owner is a JOINED root, SpecialOwner its child, when `joined`.
 */
function defineOwners(
  key: ColumnOption,
  how: { generated?: boolean; joined?: boolean; eager?: boolean; foreignKey?: ColumnOption } = {},
) {
  const primary = how.generated ? PrimaryGeneratedColumn : PrimaryColumn;
  class Owner {
    id!: any;
    name!: string;
    items!: any[];
  }
  primary(key)(Owner.prototype, "id");
  Column({ type: "varchar", length: 20 })(Owner.prototype, "name");
  OneToMany(() => Item, { mappedBy: "owner", cascade: true })(Owner.prototype, "items");
  if (how.joined) {
    Inheritance({ strategy: "JOINED" })(Owner);
    DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })(Owner);
  }
  Entity({ name: OWNER })(Owner);

  class SpecialOwner extends Owner {
    extra!: string;
  }
  if (how.joined) {
    Column({ type: "varchar", length: 20 })(SpecialOwner.prototype, "extra");
    DiscriminatorValue("special")(SpecialOwner);
    Entity({ name: SPECIAL_OWNER })(SpecialOwner);
  }

  class Item {
    id!: any;
    name!: string;
    ownerId!: any;
    owner!: Owner;
  }
  primary(key)(Item.prototype, "id");
  Column({ type: "varchar", length: 20 })(Item.prototype, "name");
  Column({ ...(how.foreignKey ?? key), name: "owner_id" })(Item.prototype, "ownerId");
  ManyToOne(() => Owner, (owner: any) => owner.items, { eager: how.eager })(Item.prototype, "owner");
  RelationColumn({ name: "owner_id" })(Item.prototype, "owner");
  if (how.joined) {
    ManyToOne(() => Owner, (owner: any) => owner.reviewed)(Item.prototype, "reviewer");
    RelationColumn({ name: "reviewer_id" })(Item.prototype, "reviewer");
  }
  Entity({ name: ITEM })(Item);
  return how.joined ? { Owner, SpecialOwner, Item } : { Owner, Item };
}

/** A key type that keeps its value to itself, so that no two look different from outside. */
class OwnerId {
  readonly #value: number;
  constructor(value: number) {
    this.#value = value;
  }
  valueOf(): number {
    return this.#value;
  }
}

export function defineRelationKeyTypesSuite(
  label: string,
  type: string,
  options: () => Record<string, any>,
): void {
  /** The key, how an entity holds 1, and the literals of 1 and 2 in SQL. */
  const keys: Array<[string, ColumnOption, unknown, string, string]> = [
    ["int", { type: "int" }, 1, "1", "2"],
    ["bigint as a number", { type: "bigint" }, 1, "1", "2"],
    ["bigint as a string", { type: "bigint", bigintMode: "string" }, "1", "1", "2"],
    ["bigint as a BigInt", { type: "bigint", bigintMode: "bigint" }, 1n, "1", "2"],
    ["varchar", { type: "varchar", length: 20 }, "01", "'01'", "'1'"],
  ];

  /** Creates the tables of `entities()`, and drops them in cleanup(). */
  const connected = async (entities: () => any[]) => {
    const connect = (synchronize: boolean, factory: () => any[]) =>
      createTestConnection({ ...options(), synchronize, logging: false }, () => ({
        entities: factory(),
      })).catch(async (error) => {
        // A boot that fails has no cleanup() to give.
        await DatabaseClient.getInstance().close();
        throw error;
      });
    const drop = async (em: any) => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    };
    if (type !== "sqlite") {
      const before = await connect(false, () => []);
      await drop(before.em);
      await before.cleanup();
    }
    const conn = await connect(true, entities);
    return {
      em: conn.em as any,
      cleanup: async () => {
        await drop(conn.em);
        await conn.cleanup();
      },
    };
  };

  describe(`[Integration][${label}] relations by the type of the key`, () => {
    describe.each(keys)("%s", (_name, key, first, one, two) => {
      describe.each([false, true])("with the join column declared: %s", (declared) => {
        let em: any;
        let fixture!: Fixture;
        let cleanup: () => Promise<void>;

        beforeAll(async () => {
          ({ em, cleanup } = await connected(() => {
            fixture = define(key, declared);
            return Object.values(fixture);
          }));
          for (const statement of [
            `INSERT INTO ${POST} (id) VALUES (${one}), (${two})`,
            `INSERT INTO ${TAG} (id) VALUES (${one}), (${two})`,
            `INSERT INTO ${POST_TAG} (post_id, tag_id) VALUES (${one}, ${one}), (${one}, ${two}), (${two}, ${two})`,
            `INSERT INTO ${COMMENT} (id, post_id) VALUES (${one}, ${one}), (${two}, ${one})`,
            `INSERT INTO ${COVER} (id, post_id) VALUES (${two}, ${one})`,
          ]) {
            await em.query(statement);
          }
        }, 60000);
        afterAll(() => cleanup?.());

        /** The two posts, the one the rows belong to first. */
        const posts = async (find: any) => {
          const rows = await em.find(fixture.Post, find);
          return rows.sort((a: any) => (a.id === first ? -1 : 1));
        };

        it("reads @OneToMany, @ManyToMany and the inverse @OneToOne", async () => {
          const [post, other] = await posts({ relations: ["comments", "tags", "cover"] });
          expect(post.id).toBe(first);
          expect(post.comments).toHaveLength(2);
          expect(post.tags).toHaveLength(2);
          expect(post.cover).toBeInstanceOf(fixture.Cover);
          expect([other.comments, other.cover]).toEqual([[], null]);
          expect(other.tags).toHaveLength(1);
        });

        it("reads a page of each collection", async () => {
          const [post, other] = await posts({
            relations: { comments: { take: 1, orderBy: { id: "ASC" } }, tags: { take: 1 } },
          });
          expect([post.comments.length, post.tags.length]).toEqual([1, 1]);
          expect([other.comments.length, other.tags.length]).toEqual([0, 1]);
        });

        it("reads @ManyToOne on a cursor page, and the relations of its target", async () => {
          const { data } = await em.findWithCursor(fixture.Comment, {
            take: 5,
            orderBy: "id",
            relations: ["post", "post.tags"],
          });
          expect(data.map((comment: any) => comment.post?.id)).toEqual([first, first]);
          expect(data[0].post.tags).toHaveLength(2);
        });

        it("counts relations", async () => {
          const [post, other] = await posts({
            withCount: { commentCount: "comments", tagCount: "tags" },
          });
          expect([post.commentCount, post.tagCount]).toEqual([2, 2]);
          expect([other.commentCount, other.tagCount]).toEqual([0, 1]);
        });
      });
    });

    /** Runs `body` with the tables of `defineOwners(key, how)`. */
    const withOwners = async (
      key: ColumnOption,
      how: Parameters<typeof defineOwners>[1],
      body: (em: any, entities: { Owner: any; Item: any; SpecialOwner?: any }) => Promise<void>,
    ) => {
      let entities!: ReturnType<typeof defineOwners>;
      const { em, cleanup } = await connected(() => {
        entities = defineOwners(key, how);
        return Object.values(entities);
      });
      try {
        await body(em, entities);
      } finally {
        await cleanup();
      }
    };

    describe.each([false, true])("a generated key, of a JOINED child: %s", (joined) => {
      it.each<[string, ColumnOption, string]>([
        ["int", { type: "int" }, "number"],
        ["bigint as a number", { type: "bigint" }, "number"],
        ["bigint as a string", { type: "bigint", bigintMode: "string" }, "string"],
        ["bigint as a BigInt", { type: "bigint", bigintMode: "bigint" }, "bigint"],
      ])("%s: save() writes it back as a read gives it", async (_name, key, form) => {
        await withOwners(key, { generated: true, joined }, async (em, { Owner, SpecialOwner }) => {
          const target = joined ? SpecialOwner : Owner;
          const item: any = { name: "i" };
          const owner: any = { name: "o", items: [item], ...(joined ? { extra: "e" } : {}) };
          const saved = await em.save(target, owner);
          const [read] = await em.find(target, { relations: ["items"] });
          expect([owner.id, item.ownerId, item.id].map((value) => typeof value)).toEqual([form, form, form]);
          expect([owner.id, item.ownerId, item.id]).toEqual([read.id, read.id, read.items[0].id]);
          expect(saved.id).toBe(read.id);
        });
      }, 60000);
    });

    it("links a cascaded row that refers to its JOINED parent through another relation too", async () => {
      await withOwners({ type: "bigint" }, { generated: true, joined: true }, async (em, { Item, SpecialOwner }) => {
        const owner: any = { name: "o", extra: "e", items: [] };
        owner.items.push({ name: "i", reviewer: owner });
        await em.save(SpecialOwner, owner);
        const [item] = await em.find(Item, { relations: ["reviewer"] });
        expect([item.ownerId, item.reviewer?.id]).toEqual([owner.id, owner.id]);
      });
    }, 60000);

    // Only MySQL takes 0 for "the next key"; the others store it.
    if (type === "mysql" || type === "mariadb") {
      it.each([false, true])("cascades the key generated for an item with id 0, of a JOINED child: %s", async (joined) => {
        await withOwners({ type: "int" }, { generated: true, joined }, async (em, { Owner, SpecialOwner, Item }) => {
          const extra = joined ? { extra: "e" } : {};
          const saved = await em.save(joined ? SpecialOwner : Owner, { id: 0, name: "o", items: [{ name: "i" }], ...extra });
          expect(saved.id).toBeGreaterThan(0);
          expect((await em.find(Item)).map((item: any) => item.ownerId)).toEqual([saved.id]);
        });
      }, 60000);
    }

    // The other databases hold a date in one form, whatever text it came as.
    if (type === "sqlite") {
      it("cascades a date key as the text the caller gave", async () => {
        await withOwners({ type: "datetime" }, {}, async (em, { Owner }) => {
          const id = "2026-01-02 00:00:00";
          await em.save(Owner, { id, name: "o", items: [{ id, name: "i" }] });
          expect(await em.query(`SELECT owner_id FROM ${ITEM}`)).toEqual([{ owner_id: id }]);
        });
      });
    }

    it("matches a decimal key, and reads the rows of saveMany() back by it", async () => {
      const key: ColumnOption = { type: "decimal", precision: 10, scale: 2 };
      await withOwners(key, { eager: true }, async (em, { Owner, Item }) => {
        await em.saveMany(Owner, [{ id: 7, name: "a" }, { id: 7.5, name: "b" }]);
        const items = await em.saveMany(Item, [
          { id: 1, name: "i", ownerId: 7 },
          { id: 2.25, name: "j", ownerId: 7.5 },
        ]);
        expect(items.map((item: any) => [item.id, item.owner.name])).toEqual([[1, "a"], [2.25, "b"]]);
        const owners = await em.find(Owner, {
          relations: ["items"],
          withCount: { itemCount: "items" },
          orderBy: { id: "ASC" },
        });
        expect(owners.map((owner: any) => [owner.items.length, owner.itemCount])).toEqual([[1, 1], [1, 1]]);
        const { data } = await em.findWithCursor(Item, { take: 5, orderBy: "id", relations: ["owner"] });
        expect(data.map((item: any) => item.owner?.name)).toEqual(["a", "b"]);
      });
    }, 60000);

    it.each<[string, ColumnOption["transformer"], (id: number) => unknown]>([
      ["text", { from: (raw: any) => `U-${raw}`, to: (id: any) => Number(String(id).slice(2)) }, (id) => `U-${id}`],
      ["an object", { from: (raw: any) => new OwnerId(Number(raw)), to: (id: any) => Number(id) }, (id) => new OwnerId(id)],
    ])("matches a key that a transformer reads as %s with a plain foreign key", async (_name, transformer, idOf) => {
      const foreignKey: ColumnOption = { type: "int" };
      await withOwners({ type: "int", transformer }, { foreignKey }, async (em, { Owner, Item }) => {
        await em.query(`INSERT INTO ${OWNER} (id, name) VALUES (1, 'a'), (2, 'b')`);
        await em.query(`INSERT INTO ${ITEM} (id, name, owner_id) VALUES (1, 'i', 1), (2, 'j', 2), (3, 'k', 2)`);
        const { data } = await em.findWithCursor(Item, { take: 5, relations: ["owner"] });
        expect(Object.fromEntries(data.map((item: any) => [item.name, item.owner?.name]))).toEqual({ i: "a", j: "b", k: "b" });
        const owners = await em.find(Owner, { relations: ["items"], withCount: { itemCount: "items" } });
        const byName = Object.fromEntries(owners.map((owner: any) => [owner.name, owner]));
        expect([byName.a.items.length, byName.b.items.length]).toEqual([1, 2]);
        expect([byName.a.itemCount, byName.b.itemCount]).toEqual([1, 2]);
        expect(Number(byName.b.id) || byName.b.id).toEqual(Number(idOf(2)) || idOf(2));
      });
    }, 60000);

    it("saves a bigint key beyond 2^53 that a transformer reads as text", async () => {
      const transformer = { from: (raw: any) => String(raw), to: (id: any) => id };
      await withOwners({ type: "bigint", transformer }, {}, async (em, { Owner }) => {
        const id = "9007199254740993";
        const saved = await em.save(Owner, { id, name: "o" });
        expect(saved.id).toBe(id);
        expect((await em.findOne(Owner, { where: { id } }))?.name).toBe("o");
      });
    }, 60000);

    it("removes a row with a BigInt key, and what it cascades to, through a buffer", async () => {
      await withOwners({ type: "bigint", bigintMode: "bigint" }, {}, async (em, { Owner, Item }) => {
        const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
        em.extend(bufferPlugin({ cascade: { remove: true }, logging: true }));
        await em.save(Owner, { id: 1n, name: "o", items: [{ id: 1n, name: "i" }] });
        const buffer = em.buffer();
        buffer.remove(await buffer.findOne(Owner, { where: { id: 1n } }));
        await buffer.flush();
        log.mockRestore();
        expect([await em.count(Owner), await em.count(Item)]).toEqual([0, 0]);
      });
    }, 60000);
  });
}
