/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: `refresh()` and `merge()` of a write buffer cover the
 * relations of an entity, not only its columns.
 *
 * `refresh()` read the foreign key and left the relation as it was, so the
 * next flush wrote the old key back over a change another process had made.
 * `merge()` into a tracked entity dropped a changed relation. A lazy relation
 * loaded the row its key named when the entity was loaded, whatever the key
 * was by then.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  ChangeTrackingPolicy,
  Entity,
  Column,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now().toString().slice(-7);
const tables = {
  author: `bufrmauthor_${stamp}`,
  shelf: `bufrmshelf_${stamp}`,
  book: `bufrmbook_${stamp}`,
  cover: `bufrmcover_${stamp}`,
  tag: `bufrmtag_${stamp}`,
  bookTags: `bufrmbooktags_${stamp}`,
};
const nothing = { inserts: 0, updates: 0, deletes: 0 };

describe("[Integration] SQLite: write buffer, relations in refresh() and merge()", () => {
  let conn: TestConnectionResult;
  let em: any;
  let Author: any;
  let Shelf: any;
  let Book: any;
  let Cover: any;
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

        @Entity({ name: tables.author })
        class AuthorEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => BookEntity, { mappedBy: "author", cascade: true })
          books!: any[];
        }

        @Entity({ name: tables.shelf })
        class ShelfEntity {
          @PrimaryColumn({ type: "int" }) room!: number;
          @PrimaryColumn({ type: "int" }) no!: number;
          @Column() name!: string;
        }

        @Entity({ name: tables.book })
        class BookEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @ManyToOne(() => AuthorEntity, (a) => a.books)
          @RelationColumn({ name: "author_id", type: "int", nullable: true })
          author!: any;
          @ManyToOne(() => ShelfEntity, (s) => s.name)
          @RelationColumn([
            { name: "shelf_room", type: "int", nullable: true, referencedColumn: "room" },
            { name: "shelf_no", type: "int", nullable: true, referencedColumn: "no" },
          ])
          shelf!: any;
          @OneToOne(() => CoverEntity, { inverseSide: "book", cascade: ["insert", "update"] })
          cover!: any;
          @ManyToMany(() => TagEntity, {
            joinTable: { name: tables.bookTags, joinColumn: "book_id", inverseJoinColumn: "tag_id" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.cover })
        class CoverEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() color!: string;
          @OneToOne(() => BookEntity, { joinColumn: "book_id", inverseSide: "cover" })
          book!: any;
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() label!: string;
        }

        Author = AuthorEntity;
        Shelf = ShelfEntity;
        Book = BookEntity;
        Cover = CoverEntity;
        Tag = TagEntity;
        return { entities: [AuthorEntity, ShelfEntity, BookEntity, CoverEntity, TagEntity] };
      },
    );
    em = conn.em;
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  let a: any;
  let b: any;
  let id: number;
  let tags: any[];

  // Book `id` of author "a" on shelf 1/1 with tag "t1"; "b", 1/2 and "t2" are free.
  beforeEach(async () => {
    for (const t of [tables.bookTags, tables.cover, tables.book, tables.author, tables.shelf, tables.tag]) {
      await em.query(`DELETE FROM "${t}"`);
    }
    [a, b] = [await em.save(Author, make(Author, { name: "a" })), await em.save(Author, make(Author, { name: "b" }))];
    for (const no of [1, 2]) await em.save(Shelf, make(Shelf, { room: 1, no, name: `1/${no}` }));
    tags = [];
    for (const label of ["t1", "t2"]) tags.push(await em.save(Tag, make(Tag, { label })));
    ({ id } = await em.save(Book, make(Book, { title: "t", author: a, shelf: { room: 1, no: 1 } })));
    await em.attachRelation(Book, id, "tags", tags[0].id);
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const row = async (): Promise<any> => {
    const [r] = (await em.query(
      `SELECT b."title", a."name" AS "author", b."shelf_room" || '/' || b."shelf_no" AS "shelf"
       FROM "${tables.book}" b LEFT JOIN "${tables.author}" a ON a."id" = b."author_id" WHERE b."id" = ${id}`,
    )) as any[];
    return { ...r };
  };
  const set = (column: string, value: number | null): Promise<unknown> =>
    em.query(`UPDATE "${tables.book}" SET "${column}" = ${value} WHERE "id" = ${id}`);
  const labels = (rows: any[]): string[] => rows.map((t) => t.label);
  const links = async (): Promise<number> => em.query(`SELECT * FROM "${tables.bookTags}"`).then((r: any[]) => r.length);

  describe("refresh()", () => {
    it("takes the relation another process changed", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author", "shelf"] });
      await set("author_id", b.id);
      await set("shelf_no", 2);

      await buf.refresh(book);

      expect(book.author.name).toBe("b");
      expect(book.shelf.name).toBe("1/2");
      expect(await buf.flush()).toEqual(nothing);
      expect(await row()).toEqual({ title: "t", author: "b", shelf: "1/2" });
    });

    it("takes a key another process cleared", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author"] });
      await set("author_id", null);

      await buf.refresh(book);

      expect(book.author ?? null).toBeNull();
      expect(await buf.flush()).toEqual(nothing);
      expect((await row()).author).toBeNull();
    });

    it.each<[string, () => unknown]>([
      ["another row", () => b],
      ["a new row", () => make(Author, { name: "new" })],
      ["a bare key", () => b.id],
      ["null", () => null],
    ])("drops a relation that was set to %s", async (_what, value) => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author"] });
      book.author = value();
      book.title = "x";

      await buf.refresh(book);

      expect(book.title).toBe("t");
      expect(book.author.name).toBe("a");
      expect(buf.dirty()).toEqual([]);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("keeps the related instance when the key is the same", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author"] });
      const { author } = book;

      await buf.refresh(book);

      expect(book.author).toBe(author);
    });

    it("loads a lazy relation by the key it read", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id } });
      await set("author_id", b.id);

      await buf.refresh(book);

      expect((await book.author).name).toBe("b");
    });

    it("follows a child that a flush gave to a parent", async () => {
      const buf = em.buffer();
      const author = await buf.findOne(Author, { where: { id: b.id }, relations: ["books"] });
      const book = await buf.findOne(Book, { where: { id } });
      author.books.push(book);
      await buf.flush();
      expect(book.author).toBe(author);
      await set("author_id", a.id);

      await buf.refresh(book);

      expect(book.author.name).toBe("a");
      expect(await buf.flush()).toEqual(nothing);
      expect((await row()).author).toBe("a");
    });

    it("undoes unsaved changes of a loaded collection in place", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["tags"] });
      const held = book.tags;
      const [first] = held;
      held.splice(0, 1, await buf.findOne(Tag, { where: { id: tags[1].id } }));

      await buf.refresh(book);

      expect(book.tags).toBe(held);
      expect(held).toEqual([first]);
      expect(await buf.flush()).toEqual(nothing);
      // It is still compared with the rows it was loaded with.
      held.length = 0;
      expect(await buf.flush()).toEqual({ ...nothing, deletes: 1 });
      expect(await links()).toBe(0);
    });

    it("keeps a wrapped collection wrapped", async () => {
      const buf = em.buffer({ changeTracking: ChangeTrackingPolicy.DEFERRED_EXPLICIT });
      const book = await buf.findOne(Book, { where: { id }, relations: ["tags"] });
      const wrapped = buf.wrapCollection(book, "tags");
      const other = await buf.findOne(Tag, { where: { id: tags[1].id } });
      wrapped.push(other);
      await buf.refresh(book);
      expect(labels(book.tags)).toEqual(["t1"]);

      book.tags.push(other);
      await buf.flush();
      expect(await links()).toBe(2);
    });

    it("unloads a collection that was assigned but never loaded", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id } });
      book.tags = [];

      await buf.refresh(book);

      expect(labels(await book.tags)).toEqual(["t1"]);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("restores the row on the other side of a @OneToOne", async () => {
      await em.save(Cover, make(Cover, { color: "red", book: { id } }));
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["cover"] });
      const { cover } = book;
      book.cover = make(Cover, { color: "blue" });

      await buf.refresh(book);

      expect(book.cover).toBe(cover);
      expect(await buf.flush()).toEqual(nothing);
      expect(await em.count(Cover)).toBe(1);
    });

    it("leaves an entity that was tracked by hand without lazy relations", async () => {
      const buf = em.buffer();
      const book = make(Book, { id, title: "old", author: { id: b.id } });
      buf.track(book);

      await buf.refresh(book);

      expect(book.title).toBe("t");
      expect(book.author).toBeUndefined();
      expect(await buf.flush()).toEqual(nothing);
      expect((await row()).author).toBe("a");
    });
  });

  describe("merge() into a tracked entity", () => {
    it.each<[string, () => Record<string, unknown>, string | null]>([
      ["a relation", () => ({ author: make(Author, { id: b.id, name: "b" }) }), "b"],
      ["a relation that is null", () => ({ author: null }), null],
      ["a relation that is a bare key", () => ({ author: b.id }), "b"],
      ["the key", () => ({ authorId: b.id }), "b"],
      ["a relation over its old key", () => ({ author: make(Author, { id: b.id, name: "b" }), authorId: a.id }), "b"],
      ["neither", () => ({ title: "new" }), "a"],
    ])("takes %s", async (_what, values, expected) => {
      for (const relations of [["author"], undefined]) {
        await set("author_id", a.id);
        const buf = em.buffer();
        const book = await buf.findOne(Book, { where: { id }, relations });

        buf.merge(make(Book, { id, title: "new", ...values() }));

        expect(buf.tracked()).toContain(book);
        await buf.flush();
        expect(await row()).toEqual({ title: "new", author: expected, shelf: "1/1" });
        // A bare key stays one, as when it is assigned.
        if (typeof book.author !== "number") expect((await book.author)?.name ?? null).toBe(expected);
        expect(await buf.flush()).toEqual(nothing);
      }
    });

    it("keeps an unsaved relation the detached entity says nothing about", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author"] });
      book.author = await buf.findOne(Author, { where: { id: b.id } });

      buf.merge(make(Book, { id, title: "new" }));
      await buf.flush();

      expect(await row()).toMatchObject({ title: "new", author: "b" });
    });

    it("points at the instance the buffer tracks for the row", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["author"] });
      const tracked = await buf.findOne(Author, { where: { id: b.id } });

      buf.merge(make(Book, { id, author: make(Author, { id: b.id, name: "b" }) }));

      expect(book.author).toBe(tracked);
    });

    it("takes a key over several columns", async () => {
      const buf = em.buffer();
      const book = await buf.findOne(Book, { where: { id }, relations: ["shelf"] });

      buf.merge(make(Book, { id, shelf: make(Shelf, { room: 1, no: 2 }) }));
      await buf.flush();

      expect((await row()).shelf).toBe("1/2");
      expect(book.shelf.no).toBe(2);
    });
  });

  it("merge() of an entity that is not tracked writes its relation", async () => {
    for (const [author, expected] of [[make(Author, { id: b.id, name: "b" }), "b"], [null, null]]) {
      const buf = em.buffer();
      buf.merge(make(Book, { id, title: "new", author }));
      await buf.flush();
      expect(await row()).toMatchObject({ title: "new", author: expected });
    }
  });

  it("a lazy relation loads the row its key names by now", async () => {
    const buf = em.buffer();
    const book = await buf.findOne(Book, { where: { id } });
    book.authorId = b.id;

    expect((await book.author).name).toBe("b");

    await buf.flush();
    expect((await row()).author).toBe("b");
  });

  it("computeChanges() lists what flush() writes", async () => {
    const buf = em.buffer();
    const author = await buf.findOne(Author, { where: { id: a.id } });
    buf.markReadOnly(author);
    author.name = "ignored";
    const book = make(Book, { title: "n", author });
    buf.persist(book);

    expect(buf.computeChanges()).toEqual({
      inserts: [{ entity: Book, data: { title: "n", authorId: a.id }, instance: book }],
      updates: [],
      deletes: [],
    });

    const explicit = em.buffer({ changeTracking: ChangeTrackingPolicy.DEFERRED_EXPLICIT });
    const loaded = await explicit.findOne(Book, { where: { id } });
    loaded.title = "x";
    expect(explicit.computeChanges().updates).toEqual([]);
    explicit.markDirty(loaded);
    expect(explicit.computeChanges().updates).toMatchObject([{ data: { title: "x" }, where: { id } }]);
  });
});
