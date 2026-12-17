/**
 * SQLite In-Memory: a failed flush puts tracked baselines back.
 *
 * A flush re-baselines some tracked entries while it runs: a cascade that
 * saves a tracked child, and the sync after a bulk updateMany(). When a
 * later step fails, the transaction rolls back and the buffer restores the
 * instances' column values, but it kept the new baselines. A retry then saw
 * the cascade child as clean, so its change never reached the row while the
 * instance kept showing it. A bulk-synced instance looked dirty instead and
 * was written once more for nothing.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

function shortTableName(prefix: string): string {
  return `${prefix}_${Date.now().toString().slice(-7)}`;
}

describe("[Integration] SQLite: buffer baselines after a failed flush", () => {
  let conn: TestConnectionResult;
  let Author: any;
  let Book: any;
  let Tag: any;

  beforeAll(async () => {
    const authorTable = shortTableName("bufffauthor");
    const bookTable = shortTableName("bufffbook");
    const tagTable = shortTableName("bufftag");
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

        @Entity({ name: authorTable })
        class AuthorEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => BookEntity, { mappedBy: "author", cascade: true })
          books!: BookEntity[];
        }

        @Entity({ name: bookTable })
        class BookEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @ManyToOne(() => AuthorEntity, (a) => a.books)
          @RelationColumn({ name: "author_id", type: "int", nullable: true })
          author!: AuthorEntity;
        }

        @Entity({ name: tagTable })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() label!: string;
        }

        Author = AuthorEntity;
        Book = BookEntity;
        Tag = TagEntity;
        return { entities: [AuthorEntity, BookEntity, TagEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  it("writes a cascade child's change on the retry after a failed flush", async () => {
    const author: any = await conn.em.save(Author, { name: "Kim" });
    const seeded: any = await conn.em.save(Book, { title: "draft", author });
    const buf: WriteBuffer = (conn.em as any).buffer();
    const loaded: any = await buf.findOne(Author, {
      where: { id: author.id },
      relations: ["books"],
    });
    const book = loaded.books[0];

    loaded.name = "Lee";
    book.title = "final";
    let failing = true;
    buf.onFlushEvent("postUpdate", (event) => {
      if (failing && event.entity === Book) throw new Error("listener failed");
    });

    await expect(buf.flush()).rejects.toThrow("listener failed");
    expect((await conn.em.findOne(Book, { where: { id: seeded.id } }) as any).title).toBe("draft");

    failing = false;
    await buf.flush();

    const row: any = await conn.em.findOne(Book, { where: { id: seeded.id } });
    expect(row.title).toBe("final");
    expect((await conn.em.findOne(Author, { where: { id: author.id } }) as any).name).toBe("Lee");
    expect(buf.dirty()).toEqual([]);
  });

  it("does not write a bulk-synced instance again on the retry", async () => {
    const kept: any = await conn.em.save(Tag, { label: "old" });
    const dropped: any = await conn.em.save(Tag, { label: "gone" });
    const buf: WriteBuffer = (conn.em as any).buffer();
    const tag: any = await buf.findOne(Tag, { where: { id: kept.id } });

    buf.updateMany(Tag, { where: { id: kept.id }, set: { label: "new" } });
    buf.deleteMany(Tag, { id: dropped.id });
    let failing = true;
    const original = conn.em.delete.bind(conn.em);
    const spy = jest
      .spyOn(Object.getPrototypeOf(conn.em), "delete")
      .mockImplementation(async function (this: unknown, ...args: unknown[]) {
        if (failing) throw new Error("delete failed");
        return (original as (...a: unknown[]) => unknown)(...args);
      });

    try {
      await expect(buf.flush()).rejects.toThrow("delete failed");
      expect(tag.label).toBe("old");
      failing = false;
      await expect(buf.flush()).resolves.toEqual({ updates: 1, inserts: 0, deletes: 1 });
    } finally {
      spy.mockRestore();
    }

    expect(tag.label).toBe("new");
    expect((await conn.em.findOne(Tag, { where: { id: kept.id } }) as any).label).toBe("new");
    expect(await conn.em.findOne(Tag, { where: { id: dropped.id } })).toBeNull();
  });
});
