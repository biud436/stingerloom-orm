/**
 * SQLite In-Memory: a write buffer inserts the new rows a `@ManyToMany`
 * collection holds and links every one of them, once.
 *
 * - A new row added to the collection of a loaded entity with no other
 *   change was dropped, and the flush reported success.
 * - A new row whose key the application chooses was linked without being
 *   inserted, which the join table's foreign key refused.
 * - A row given to `persist()` as well was written twice.
 * - The relations of a new row were not cascaded.
 * - The links of an entity `persist()` updated, because its chosen key names
 *   an existing row, were dropped, and so were those of a new entity in a
 *   buffer that syncs the links but does not cascade.
 * - A link given to a row that orphan removal deletes in the same flush
 *   failed on the join table's foreign key.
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
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now().toString().slice(-7);
const tables = {
  post: `bufm2mpost_${stamp}`,
  page: `bufm2mpage_${stamp}`,
  tag: `bufm2mtag_${stamp}`,
  label: `bufm2mlabel_${stamp}`,
  color: `bufm2mcolor_${stamp}`,
  alias: `bufm2malias_${stamp}`,
  blog: `bufm2mblog_${stamp}`,
  entry: `bufm2mentry_${stamp}`,
  note: `bufm2mnote_${stamp}`,
  entryTags: `bufm2mentrytags_${stamp}`,
  noteTags: `bufm2mnotetags_${stamp}`,
  postTags: `bufm2mposttags_${stamp}`,
  postLabels: `bufm2mpostlabels_${stamp}`,
  pageTags: `bufm2mpagetags_${stamp}`,
};

describe("[Integration] SQLite: write buffer @ManyToMany cascade", () => {
  let conn: TestConnectionResult;
  let Post: any;
  let Page: any;
  let Tag: any;
  let Label: any;
  let Color: any;
  let Alias: any;
  let Blog: any;
  let Entry: any;
  let Note: any;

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
          @ManyToMany(() => TagEntity, {
            cascade: true,
            joinTable: { name: tables.postTags, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
          @ManyToMany(() => LabelEntity, {
            cascade: true,
            joinTable: { name: tables.postLabels, joinColumn: "post_id", inverseJoinColumn: "label_code" },
          })
          labels!: any[];
        }

        // The application chooses a page's key.
        @Entity({ name: tables.page })
        class PageEntity {
          @PrimaryColumn() slug!: string;
          @Column() name!: string;
          @ManyToMany(() => TagEntity, {
            cascade: true,
            joinTable: { name: tables.pageTags, joinColumn: "page_slug", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @OneToOne(() => ColorEntity, { cascade: true })
          @RelationColumn({ name: "color_id", type: "int", nullable: true })
          color!: any;
          @OneToMany(() => AliasEntity, { mappedBy: "tag", cascade: true })
          aliases!: any[];
        }

        @Entity({ name: tables.label })
        class LabelEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
        }

        @Entity({ name: tables.color })
        class ColorEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
        }

        @Entity({ name: tables.alias })
        class AliasEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => TagEntity, (t) => t.aliases)
          @RelationColumn({ name: "tag_id", type: "int", nullable: false })
          tag!: any;
        }

        // A blog holds entries, an entry holds notes; both of them hold tags.
        @Entity({ name: tables.blog })
        class BlogEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => EntryEntity, { mappedBy: "blog", cascade: true })
          entries!: any[];
        }

        @Entity({ name: tables.entry })
        class EntryEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => BlogEntity, (b) => b.entries)
          @RelationColumn({ name: "blog_id", type: "int", nullable: true })
          blog!: any;
          @OneToMany(() => NoteEntity, { mappedBy: "entry", cascade: true })
          notes!: any[];
          @ManyToMany(() => TagEntity, {
            cascade: true,
            joinTable: { name: tables.entryTags, joinColumn: "entry_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.note })
        class NoteEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => EntryEntity, (e) => e.notes)
          @RelationColumn({ name: "entry_id", type: "int", nullable: true })
          entry!: any;
          @ManyToMany(() => TagEntity, {
            cascade: true,
            joinTable: { name: tables.noteTags, joinColumn: "note_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        Blog = BlogEntity;
        Entry = EntryEntity;
        Note = NoteEntity;
        Post = PostEntity;
        Page = PageEntity;
        Tag = TagEntity;
        Label = LabelEntity;
        Color = ColorEntity;
        Alias = AliasEntity;
        return {
          entities: [
            PostEntity, PageEntity, TagEntity, LabelEntity, ColorEntity, AliasEntity,
            BlogEntity, EntryEntity, NoteEntity,
          ],
        };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  beforeEach(async () => {
    for (const t of [
      tables.postTags, tables.postLabels, tables.pageTags, tables.entryTags, tables.noteTags,
      tables.note, tables.entry, tables.blog, tables.alias, tables.post, tables.page, tables.tag, tables.label, tables.color,
    ]) {
      await conn.em.query(`DELETE FROM "${t}"`);
    }
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const names = async (table: string): Promise<string[]> =>
    ((await conn.em.query(`SELECT "name" FROM "${table}" ORDER BY "name"`)) as any[]).map((r) => r.name);
  /** The names of the tags each post is linked to. */
  const links = async (): Promise<string[]> =>
    (
      (await conn.em.query(
        `SELECT p."name" || '-' || t."name" AS "link" FROM "${tables.postTags}" j
         JOIN "${tables.post}" p ON p."id" = j."post_id" JOIN "${tables.tag}" t ON t."id" = j."tag_id"
         ORDER BY 1`,
      )) as any[]
    ).map((r) => r.link);
  const linkCount = async (table: string): Promise<number> =>
    Number(((await conn.em.query(`SELECT COUNT(*) AS "n" FROM "${table}"`)) as any[])[0].n);
  const load = async (buf: WriteBuffer, name: string, relations = ["tags", "labels"]): Promise<any> => {
    const { id } = (await conn.em.save(Post, make(Post, { name }))) as any;
    return buf.findOne(Post, { where: { id }, relations } as any);
  };
  const nothing = { inserts: 0, updates: 0, deletes: 0 };

  const modes: Array<[string, Record<string, unknown>]> = [
    ["default", {}],
    ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
  ];

  describe.each(modes)("%s", (_name, options) => {
    it("inserts and links a new row added to a loaded entity with no other change", async () => {
      const buf = conn.em.buffer(options);
      const post = await load(buf, "p");
      const tag = make(Tag, { name: "a" });
      post.tags.push(tag);

      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });

      expect(await links()).toEqual(["p-a"]);
      // The tag is tracked from here on.
      tag.name = "b";
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await links()).toEqual(["p-b"]);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("inserts a new row whose key the application chooses, and links one that exists", async () => {
      await conn.em.save(Label, make(Label, { code: "old", name: "kept" }));
      const buf = conn.em.buffer(options);
      const loaded = await load(buf, "loaded");
      loaded.labels.push(make(Label, { code: "x", name: "x" }), make(Label, { code: "old", name: "ignored" }));
      buf.persist(make(Post, { name: "new", labels: [make(Label, { code: "y", name: "y" })] }));

      expect(await buf.flush()).toEqual({ inserts: 6, updates: 0, deletes: 0 });

      expect(await names(tables.label)).toEqual(["kept", "x", "y"]);
      expect(await linkCount(tables.postLabels)).toBe(3);
    });

    it("writes a row given to persist() as well once, whichever comes first", async () => {
      const buf = conn.em.buffer(options);
      const [a, b, c] = ["a", "b", "c"].map((name) => make(Tag, { name }));
      const post = make(Post, { name: "new", tags: [a, b] });
      buf.persist(a).persist(post).persist(b);
      const loaded = await load(buf, "loaded");
      buf.persist(c);
      loaded.tags.push(c, a);

      expect(await buf.flush()).toEqual({ inserts: 8, updates: 0, deletes: 0 });

      expect(await links()).toEqual(["loaded-a", "loaded-c", "new-a", "new-b"]);
      expect([a.version, b.version, c.version]).toEqual([1, 1, 1]);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("cascades the relations of a new row", async () => {
      const buf = conn.em.buffer(options);
      const tagWith = (name: string): any =>
        make(Tag, {
          name,
          color: make(Color, { name: `color ${name}` }),
          aliases: [make(Alias, { name: `alias ${name}` })],
        });
      const loaded = await load(buf, "loaded");
      loaded.tags.push(tagWith("a"));
      buf.persist(make(Post, { name: "new", tags: [tagWith("b")] }));

      await buf.flush();

      expect(await links()).toEqual(["loaded-a", "new-b"]);
      expect(await names(tables.color)).toEqual(["color a", "color b"]);
      expect(await names(tables.alias)).toEqual(["alias a", "alias b"]);
      expect(await conn.em.query(`SELECT "id" FROM "${tables.tag}" WHERE "color_id" IS NULL`)).toEqual([]);
    });

    it("shares one new row between two entities, and links a repeated one once", async () => {
      const buf = conn.em.buffer(options);
      const tag = make(Tag, { name: "shared" });
      const loaded = await load(buf, "loaded");
      loaded.tags.push(tag, tag);
      buf.persist(make(Post, { name: "new", tags: [tag, tag] }));

      expect(await buf.flush()).toEqual({ inserts: 4, updates: 0, deletes: 0 });

      expect(await names(tables.tag)).toEqual(["shared"]);
      expect(await links()).toEqual(["loaded-shared", "new-shared"]);
    });

    it("links a bare key as it is", async () => {
      const { id } = (await conn.em.save(Tag, make(Tag, { name: "a" }))) as any;
      const buf = conn.em.buffer(options);
      const loaded = await load(buf, "loaded");
      loaded.tags.push(id);
      buf.persist(make(Post, { name: "new", tags: [id] }));

      expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 0 });

      expect(await names(tables.tag)).toEqual(["a"]);
      expect(await links()).toEqual(["loaded-a", "new-a"]);
    });

    it("keeps the link of a row that is replaced by another instance of it", async () => {
      const buf = conn.em.buffer(options);
      const post = make(Post, { name: "p", tags: [make(Tag, { name: "a" })] });
      buf.persist(post);
      await buf.flush();
      post.tags = [make(Tag, { id: post.tags[0].id, name: "a" })];

      await buf.flush();

      expect(await links()).toEqual(["p-a"]);
    });

    it("links the rows of a persisted entity that already exists", async () => {
      const old = (await conn.em.save(Tag, make(Tag, { name: "old" }))) as any;
      await conn.em.save(Page, make(Page, { slug: "home", name: "before", tags: [old] }));
      const buf = conn.em.buffer(options);
      const again = make(Tag, { id: old.id, name: "old" });
      buf.persist(make(Page, { slug: "home", name: "after", tags: [again, make(Tag, { name: "new" })] }));

      // The page, the new tag and its link; the old link is already there.
      expect(await buf.flush()).toEqual({ inserts: 2, updates: 1, deletes: 0 });

      expect(await names(tables.page)).toEqual(["after"]);
      expect(await linkCount(tables.pageTags)).toBe(2);
    });

    it("undoes the cascade when the flush fails, and repeats it on the retry", async () => {
      const buf = conn.em.buffer(options);
      const post = await load(buf, "p");
      const tag = make(Tag, { name: "a", aliases: [make(Alias, { name: "x" })] });
      post.tags.push(tag);
      buf.persist(make(Post, { name: "new", tags: [tag] }));
      // A DELETE runs after every insert and link of the flush.
      buf.delete(Page, { slug: "none" } as any);
      let fail = true;
      buf.onFlushEvent("preDelete", () => {
        if (fail) throw new Error("injected");
      });

      await expect(buf.flush()).rejects.toThrow("injected");
      expect([tag.id, tag.aliases[0].id]).toEqual([undefined, undefined]);
      expect(await names(tables.tag)).toEqual([]);

      fail = false;
      expect(await buf.flush()).toEqual({ inserts: 5, updates: 0, deletes: 1 });
      expect(await links()).toEqual(["new-a", "p-a"]);
      expect(await names(tables.alias)).toEqual(["x"]);
    });
  });

  it("links a reference to a row that was not loaded", async () => {
    const { id } = (await conn.em.save(Tag, make(Tag, { name: "a" }))) as any;
    const buf = conn.em.buffer();
    const post = await load(buf, "p");
    post.tags.push(buf.getReference(Tag, id));

    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    expect(await links()).toEqual(["p-a"]);
  });

  it("reports a link another connection added first when one side alone declares the relation", async () => {
    const tag = (await conn.em.save(Tag, make(Tag, { name: "a" }))) as any;
    const buf = conn.em.buffer();
    const post = await load(buf, "p");
    await conn.em.attachRelation(Post, post.id, "tags", tag.id);
    post.tags.push(tag);

    await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_UNIQUE_VIOLATION" });
  });

  it("skips the links a collection has when an array is assigned to it unloaded", async () => {
    const tags: any[] = [];
    for (const name of ["a", "b", "c"]) tags.push(await conn.em.save(Tag, make(Tag, { name })));
    const buf = conn.em.buffer();
    const { id } = (await conn.em.save(Post, make(Post, { name: "p" }))) as any;
    for (const tag of tags.slice(0, 2)) await conn.em.attachRelation(Post, id, "tags", tag.id);
    const post: any = await buf.findOne(Post, { where: { id } } as any);
    post.tags = [tags[1].id, tags[2].id];

    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    expect(await links()).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("writes an edit to a loaded row of the collection as usual", async () => {
    const buf = conn.em.buffer();
    const post = make(Post, { name: "p", tags: [make(Tag, { name: "a" })] });
    buf.persist(post);
    await buf.flush();
    const other = conn.em.buffer();
    const loaded: any = await other.findOne(Post, { where: { id: post.id }, relations: ["tags"] } as any);
    loaded.tags[0].name = "b";

    expect(await other.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
    expect(await links()).toEqual(["p-b"]);
  });

  it("links nothing to the rows an orphan removal deleted", async () => {
    const buf = conn.em.buffer({ orphanRemoval: true });
    const note = make(Note, { name: "n", tags: [] });
    const entry = make(Entry, { name: "e", tags: [], notes: [note] });
    const blog = make(Blog, { name: "b", entries: [entry] });
    const tag = make(Tag, { name: "a" });
    buf.persist(blog).persist(tag);
    await buf.flush();

    blog.entries = [];
    entry.tags.push(tag);
    note.tags.push(tag);

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 1 });
    expect(await names(tables.note)).toEqual([]);
    expect(new Set(buf.tracked())).toEqual(new Set([blog, tag]));
  });

  // `manyToManySync` follows `cascade.persist` unless it is set.
  it.each([
    [{ cascade: false, manyToManySync: true }, ["loaded-a", "new-a"]],
    [{ cascade: false }, []],
  ])("links existing rows, and inserts none, with %j", async (options, expected) => {
    const { id } = (await conn.em.save(Tag, make(Tag, { name: "a" }))) as any;
    const buf = conn.em.buffer(options);
    const loaded = await load(buf, "loaded");
    const tag = make(Tag, { id, name: "a" });
    loaded.tags.push(tag);
    buf.persist(make(Post, { name: "new", tags: [tag] }));

    await buf.flush();

    expect(await links()).toEqual(expected);
    expect(await names(tables.tag)).toEqual(["a"]);
  });

  it("refuses to link an unsaved row that nothing writes", async () => {
    const buf = conn.em.buffer({ cascade: false, manyToManySync: true });
    const post = await load(buf, "p");
    const tag = make(Tag, { name: "unsaved" });
    post.tags.push(tag);

    await expect(buf.flush()).rejects.toMatchObject({
      code: "ORM_INVALID_QUERY",
      message: expect.stringContaining("PostEntity.tags holds a TagEntity that this flush does not write"),
    });
    const other = make(Tag, { name: "other" });
    buf.persist(tag).persist(make(Post, { name: "new", tags: [other] }));
    await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_INVALID_QUERY" });
    expect([await names(tables.post), await names(tables.tag)]).toEqual([["p"], []]);

    // The flush was rolled back and kept its work: a retry does all of it.
    buf.persist(other);
    expect(await buf.flush()).toEqual({ inserts: 5, updates: 0, deletes: 0 });
    expect(await links()).toEqual(["new-other", "p-unsaved"]);
  });

  it("fails on the join table for an unsaved row whose key the caller chose", async () => {
    const buf = conn.em.buffer({ cascade: false, manyToManySync: true });
    const post = make(Post, { name: "new", labels: [make(Label, { code: "x", name: "x" })] });
    buf.persist(post);

    await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_FK_VIOLATION" });
    expect(await names(tables.post)).toEqual([]);

    buf.persist(post.labels[0]);
    expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 0 });
  });

  it("leaves an unsaved row to the caller in an automatic flush", async () => {
    const buf = conn.em.buffer({ cascade: false, manyToManySync: true, flushMode: FlushMode.AUTO });
    const post = await load(buf, "p");
    const tag = make(Tag, { name: "a" });
    post.tags.push(tag);

    expect(await buf.find(Label)).toEqual([]);
    buf.persist(tag);
    expect((await buf.find(Tag)).length).toBe(1);
    expect(await links()).toEqual(["p-a"]);
  });

  it("ignores an unsaved row in a buffer that does not sync the links", async () => {
    const buf = conn.em.buffer({ cascade: false });
    buf.persist(make(Post, { name: "new", tags: [make(Tag, { name: "unsaved" })] }));

    expect(await buf.flush()).toEqual({ inserts: 1, updates: 0, deletes: 0 });
    expect(await names(tables.tag)).toEqual([]);
  });

  it("previews the new rows and the links of new and loaded entities", async () => {
    const buf = conn.em.buffer();
    const loaded = await load(buf, "loaded");
    const queued = make(Tag, { name: "queued" });
    buf.persist(queued);
    loaded.tags.push(make(Tag, { name: "a" }), queued);
    buf.persist(make(Post, { name: "new", tags: [make(Tag, { name: "b" }), queued] }));

    const entries = buf.preview();

    const inserted = (entity: string): any[] =>
      entries.filter((e) => e.entity === entity).map((e) => (e as any).data);
    expect(entries.every((e) => e.action === "insert")).toBe(true);
    expect(inserted("TagEntity").map((d) => d.name).sort()).toEqual(["a", "b", "queued"]);
    expect(inserted("PostEntity").map((d) => d.name)).toEqual(["new"]);
    // Two links per post; only the loaded post's key is known.
    expect(inserted(tables.postTags)).toHaveLength(4);
    expect(inserted(tables.postTags).filter((d) => d.post_id === loaded.id)).toHaveLength(2);
  });
});
