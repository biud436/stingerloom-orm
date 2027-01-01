/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Saving a row back after a read gave its to-one relation as `null` because
 * the related row is soft-deleted: the foreign key stays. It is cleared by the
 * key property, or by a `null` the application sets itself.
 */
import "reflect-metadata";
import {
  Column, DeletedAt, Entity, ManyToOne, OneToMany, OneToOne, PrimaryGeneratedColumn, RelationColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["hpk_book", "hpk_shelf", "hpk_author"];

function defineEntities() {
  @Entity({ name: "hpk_author" })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @DeletedAt() deletedAt?: Date | null;
  }

  @Entity({ name: "hpk_shelf" })
  class Shelf {
    @PrimaryGeneratedColumn() id!: number;
    @OneToMany(() => Book, { mappedBy: "shelf" }) books!: any[];
  }

  @Entity({ name: "hpk_book" })
  class Book {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    /** The join column has no property of its own. */
    @ManyToOne(() => Author, (author: any) => author.id)
    @RelationColumn({ name: "author_id", type: "int", nullable: true })
    author!: any;
    /** The join column is declared as `editorId`. */
    @Column({ type: "int", name: "editor_id", nullable: true }) editorId!: number | null;
    @ManyToOne(() => Author, (author: any) => author.id)
    @RelationColumn({ name: "editor_id", type: "int", nullable: true })
    editor!: any;
    @OneToOne(() => Author, { joinColumn: "owner_id", nullable: true } as any) owner!: any;
    @ManyToOne(() => Author, (author: any) => author.id, { lazy: true })
    @RelationColumn({ name: "critic_id", type: "int", nullable: true })
    critic!: any;
    @ManyToOne(() => Shelf, (shelf: Shelf) => shelf.books)
    @RelationColumn({ name: "shelf_id", type: "int", nullable: true })
    shelf!: any;
  }

  return { Author, Shelf, Book };
}

export function defineHiddenParentKeySuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: saving a row whose related row a read left out`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    let gone: number;
    let live: number;
    let id: number;
    const relations = ["author", "editor", "owner"];

    const keys = async () => {
      const [row] = await em.query(`SELECT author_id, editor_id, owner_id, critic_id FROM hpk_book WHERE id = ${id}`);
      return [row.author_id, row.editor_id, row.owner_id, row.critic_id];
    };
    const read = () => em.findOne(E.Book, { where: { id }, relations });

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
      gone = (await em.save(E.Author, { name: "gone" })).id;
      live = (await em.save(E.Author, { name: "live" })).id;
      const shelf = await em.save(E.Shelf, {});
      const parent = { id: gone };
      ({ id } = await em.save(E.Book, {
        title: "first", author: parent, editor: parent, owner: parent, critic: parent, shelf,
      }));
      await em.softDelete(E.Author, { id: gone });
    });

    const reads: Array<[string, () => Promise<any>]> = [
      ["findOne()", read],
      ["find()", async () => (await em.find(E.Book, { where: { id }, relations }))[0]],
      ["findWithCursor()", async () => (await em.findWithCursor(E.Book, { take: 5, relations, orderBy: "id" })).data[0]],
      ["a nested relation", async () => (await em.find(E.Shelf, { relations: relations.map((name) => `books.${name}`) }))[0].books[0]],
      ["the query builder", async () =>
        (await em.createQueryBuilder(E.Book, "b")
          .leftJoinRelationAndSelect("b.author", "a")
          .leftJoinRelationAndSelect("b.editor", "e")
          .leftJoinRelationAndSelect("b.owner", "o")
          .getMany())[0]],
    ];

    it.each(reads)("%s: save() keeps the keys", async (_name, load) => {
      const book = await load();
      expect([book.author, book.editor, book.owner]).toEqual([null, null, null]);
      book.title = "second";
      await em.save(E.Book, book);
      expect(await keys()).toEqual([gone, gone, gone, gone]);
      expect((await em.findOne(E.Book, { where: { id } })).title).toBe("second");
    });

    it("saveMany() keeps the keys", async () => {
      const book = await read();
      book.title = "second";
      await em.saveMany(E.Book, [book]);
      expect(await keys()).toEqual([gone, gone, gone, gone]);
    });

    it("a lazy relation that was loaded keeps its key", async () => {
      const book = await em.findOne(E.Book, { where: { id } });
      expect(await book.critic).toBeFalsy();
      await em.save(E.Book, book);
      expect(await keys()).toEqual([gone, gone, gone, gone]);
    });

    describe("through a write buffer", () => {
      const given: Array<[string, (buf: any) => Promise<any>]> = [
        ["read by it", (buf) => buf.findOne(E.Book, { where: { id }, relations })],
        ["tracked", async (buf) => {
          const book = await read();
          buf.track(book);
          return book;
        }],
        ["merged into a tracked one", async (buf) => {
          const book = await buf.findOne(E.Book, { where: { id } });
          const detached = await read();
          detached.title = "merged";
          buf.merge(detached);
          return book;
        }],
      ];

      it.each(given)("a row %s keeps the keys", async (_name, take) => {
        const buf = em.buffer();
        const book = await take(buf);
        book.title = "second";
        await buf.flush();
        expect(await keys()).toEqual([gone, gone, gone, gone]);
        expect((await em.findOne(E.Book, { where: { id } })).title).toBe("second");
      });

      it.each([["null", () => null], ["another key", () => live]])(
        "a key property set to %s is stored",
        async (_name, key) => {
          const buf = em.buffer();
          const book = await buf.findOne(E.Book, { where: { id }, relations });
          Object.assign(book, { authorId: key(), editorId: key(), ownerId: key() });
          await buf.flush();
          expect(await keys()).toEqual([key(), key(), key(), gone]);
        },
      );
    });

    it("a key property set to null clears the key", async () => {
      const book = await read();
      Object.assign(book, { authorId: null, editorId: null, ownerId: null });
      await em.save(E.Book, book);
      expect(await keys()).toEqual([null, null, null, gone]);
    });

    it("a key property set to another key is stored", async () => {
      const book = await read();
      Object.assign(book, { authorId: live, editorId: live, ownerId: live });
      await em.save(E.Book, book);
      expect(await keys()).toEqual([live, live, live, gone]);
    });

    it("a related row set in its place is stored, and null then clears it", async () => {
      const book = await read();
      const other = await em.findOne(E.Author, { where: { id: live } });
      Object.assign(book, { author: other, editor: other, owner: other });
      await em.save(E.Book, book);
      expect(await keys()).toEqual([live, live, live, gone]);
      Object.assign(book, { author: null, editor: null, owner: null });
      await em.save(E.Book, book);
      expect(await keys()).toEqual([null, null, null, gone]);
    });

    it("null in place of a related row that was read still clears the key", async () => {
      await em.restore(E.Author, { id: gone });
      const book = await read();
      expect(book.author.id).toBe(gone);
      Object.assign(book, { author: null, editor: null, owner: null });
      await em.save(E.Book, book);
      expect(await keys()).toEqual([null, null, null, gone]);
    });
  });
}
