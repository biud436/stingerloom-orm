/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: an array assigned to a `@OneToMany` or `@ManyToMany`
 * that was never loaded adds its rows to the relation.
 *
 * The buffer had nothing to compare such an array with and ignored it: the
 * flush reported success and wrote nothing, or, when the entity had a change
 * of its own, inserted new `@ManyToMany` rows without linking them. A child
 * moved that way out of a loaded parent was deleted by `orphanRemoval`. The
 * rows the relation has in the database are not known, so they are kept, as
 * `save()` keeps them.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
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

const stamp = Date.now().toString().slice(-7);
const tables = {
  post: `bufacpost_${stamp}`,
  comment: `bufaccomment_${stamp}`,
  note: `bufacnote_${stamp}`,
  tag: `bufactag_${stamp}`,
  postTags: `bufacposttags_${stamp}`,
};

describe("[Integration] SQLite: write buffer, arrays assigned to unloaded collections", () => {
  let conn: TestConnectionResult;
  let Post: any;
  let Comment: any;
  let Note: any;
  let Tag: any;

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

        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => CommentEntity, { mappedBy: "post", cascade: true })
          comments!: any[];
          // No cascade: the buffer writes nothing for it.
          @OneToMany(() => NoteEntity, { mappedBy: "post" })
          notes!: any[];
          @ManyToMany(() => TagEntity, {
            joinTable: { name: tables.postTags, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.comment })
        class CommentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => PostEntity, (p) => p.comments)
          @RelationColumn({ name: "post_id", type: "int", nullable: true })
          post!: any;
        }

        @Entity({ name: tables.note })
        class NoteEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => PostEntity, (p) => p.notes)
          @RelationColumn({ name: "post_id", type: "int", nullable: true })
          post!: any;
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToMany(() => PostEntity, { mappedBy: "tags" })
          posts!: any[];
        }

        Post = PostEntity;
        Comment = CommentEntity;
        Note = NoteEntity;
        Tag = TagEntity;
        return { entities: [PostEntity, CommentEntity, NoteEntity, TagEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  let post: any;
  let tags: any[];

  // A post with comment "c1" that is linked to tag "t1"; tag "t2" is free.
  beforeEach(async () => {
    for (const t of [tables.postTags, tables.comment, tables.note, tables.tag, tables.post]) {
      await conn.em.query(`DELETE FROM "${t}"`);
    }
    post = await conn.em.save(Post, make(Post, { name: "p" }));
    await conn.em.save(Comment, make(Comment, { name: "c1", post }));
    tags = [];
    for (const name of ["t1", "t2"]) tags.push(await conn.em.save(Tag, make(Tag, { name })));
    await conn.em.attachRelation(Post, post.id, "tags", tags[0].id);
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  /** "<post>-<tag>" for each link, and "<post>><comment>" for each comment. */
  const links = async (): Promise<string[]> =>
    (
      (await conn.em.query(
        `SELECT p."name" || '-' || t."name" AS "l" FROM "${tables.postTags}" j
         JOIN "${tables.post}" p ON p."id" = j."post_id" JOIN "${tables.tag}" t ON t."id" = j."tag_id" ORDER BY 1`,
      )) as any[]
    ).map((r) => r.l);
  const comments = async (): Promise<string[]> =>
    (
      (await conn.em.query(
        `SELECT p."name" || '>' || c."name" AS "l" FROM "${tables.comment}" c
         LEFT JOIN "${tables.post}" p ON p."id" = c."post_id" ORDER BY 1`,
      )) as any[]
    ).map((r) => r.l);
  const nothing = { inserts: 0, updates: 0, deletes: 0 };

  const modes: Array<[string, Record<string, unknown>]> = [
    ["default", {}],
    ["orphanRemoval, batched", { orphanRemoval: true, batchInsert: true, batchUpdate: true }],
  ];

  describe.each(modes)("%s", (_name, options) => {
    it("links the rows of a @ManyToMany and keeps the links it has", async () => {
      const buf = conn.em.buffer(options);
      const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
      // "t1" is linked already.
      loaded.tags = [make(Tag, { name: "new" }), tags[1].id, buf.getReference(Tag, tags[0].id)];

      expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 0 });
      expect(await links()).toEqual(["p-new", "p-t1", "p-t2"]);
      expect(await buf.flush()).toEqual(nothing);

      // From here on the buffer compares with what the array held.
      loaded.tags = loaded.tags.slice(0, 1);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 2 });
      expect(await links()).toEqual(["p-new"]);
    });

    it("links the rows when the entity has a change of its own", async () => {
      const buf = conn.em.buffer(options);
      const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
      loaded.name = "q";
      loaded.tags = [make(Tag, { name: "new" })];
      loaded.comments = [make(Comment, { name: "c2" })];

      expect(await buf.flush()).toEqual({ inserts: 3, updates: 1, deletes: 0 });
      expect(await links()).toEqual(["q-new", "q-t1"]);
      expect(await comments()).toEqual(["q>c1", "q>c2"]);
    });

    it("links the rows from the inverse side", async () => {
      const buf = conn.em.buffer(options);
      const tag: any = await buf.findOne(Tag, { where: { id: tags[0].id } } as any);
      tag.posts = [make(Post, { name: "new" }), post.id];

      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });
      expect(await links()).toEqual(["new-t1", "p-t1"]);
    });

    it("inserts the children of a @OneToMany and keeps the ones it has", async () => {
      const buf = conn.em.buffer(options);
      const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
      const child = make(Comment, { name: "c2" });
      loaded.comments = [child];

      expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
      expect(await comments()).toEqual(["p>c1", "p>c2"]);
      expect(child.post).toBe(loaded);
      child.name = "c3";
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await comments()).toEqual(["p>c1", "p>c3"]);
    });

    it("moves a child out of a loaded parent", async () => {
      const buf = conn.em.buffer(options);
      const from: any = await buf.findOne(Post, { where: { id: post.id }, relations: ["comments"] } as any);
      const { id } = (await conn.em.save(Post, make(Post, { name: "q" }))) as any;
      const to: any = await buf.findOne(Post, { where: { id } } as any);
      to.comments = from.comments.splice(0, 1);

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await comments()).toEqual(["q>c1"]);
    });
  });

  it("adds the rows assigned to a reference, and to an entity persisted without them", async () => {
    const buf = conn.em.buffer();
    const reference = buf.getReference(Post, post.id) as any;
    reference.tags = [tags[1].id];
    const persisted = make(Post, { name: "new" });
    buf.persist(persisted);
    expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });

    persisted.tags = [tags[1].id];
    persisted.comments = [make(Comment, { name: "c2" })];
    expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });
    expect(await links()).toEqual(["new-t2", "p-t1", "p-t2"]);
    expect(await comments()).toEqual(["new>c2", "p>c1"]);
  });

  it("adds the rows assigned while a lazy load is running", async () => {
    const buf = conn.em.buffer();
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    const load = loaded.tags;
    loaded.tags = [tags[1].id];
    await load;

    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    expect(await links()).toEqual(["p-t1", "p-t2"]);
  });

  it("replaces the rows once the collection was loaded", async () => {
    const buf = conn.em.buffer({ orphanRemoval: true });
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    await loaded.tags;
    await loaded.comments;
    loaded.tags = [tags[1].id];
    loaded.comments = [];

    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 2 });
    expect(await links()).toEqual(["p-t2"]);
    expect(await comments()).toEqual([]);
  });

  it("writes nothing for an empty array, or for a @OneToMany that does not cascade", async () => {
    const buf = conn.em.buffer({ orphanRemoval: true });
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    loaded.tags = [];
    loaded.comments = [];
    loaded.notes = [make(Note, { name: "n" })];

    expect(await buf.flush()).toEqual(nothing);
    expect(await links()).toEqual(["p-t1"]);
    expect(await comments()).toEqual(["p>c1"]);
    expect(await conn.em.count(Note)).toBe(0);
  });

  it("flushes the rows before a query in FlushMode.AUTO", async () => {
    const buf = conn.em.buffer({ flushMode: FlushMode.AUTO });
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    loaded.comments = [make(Comment, { name: "c2" })];

    const found = await buf.find(Comment);

    expect(found.map((c: any) => c.name).sort()).toEqual(["c1", "c2"]);
  });

  it("previews the rows, and repeats them on the retry of a failed flush", async () => {
    const buf = conn.em.buffer();
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    const child = make(Comment, { name: "c2" });
    loaded.comments = [child];
    loaded.tags = [tags[1].id];
    buf.delete(Note, { name: "none" } as any);
    let fail = true;
    buf.onFlushEvent("preDelete", () => {
      if (fail) throw new Error("injected");
    });

    expect(buf.preview().map(({ action, entity }) => `${action} ${entity}`)).toEqual([
      "insert CommentEntity",
      `insert ${tables.postTags}`,
      "delete NoteEntity",
    ]);
    await expect(buf.flush()).rejects.toThrow("injected");
    expect(child.id).toBeUndefined();

    fail = false;
    expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 1 });
    expect(await comments()).toEqual(["p>c1", "p>c2"]);
    expect(await links()).toEqual(["p-t1", "p-t2"]);
  });

  it("drops the rows when the entity is refreshed before the flush", async () => {
    const buf = conn.em.buffer();
    const loaded: any = await buf.findOne(Post, { where: { id: post.id } } as any);
    loaded.tags = [tags[1].id];
    await buf.refresh(loaded);

    expect(await buf.flush()).toEqual(nothing);
    expect(await links()).toEqual(["p-t1"]);
  });
});
