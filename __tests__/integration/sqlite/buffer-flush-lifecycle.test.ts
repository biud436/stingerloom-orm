/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: what a write buffer knows after a flush is what the
 * database holds.
 *
 * Work queued or changed while a flush ran was dropped, two flushes at the
 * same time wrote the same rows twice, and an error of `onFlush` or the
 * rollback of a savepoint left the buffer with keys of rows that were not
 * there. A row inserted by a flush also missed the bulk operations of that
 * flush, and a read that triggered an auto-flush was answered from the cache
 * as it was before it.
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
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now().toString().slice(-7);
const tables = {
  author: `bufflauthor_${stamp}`,
  book: `bufflbook_${stamp}`,
  log: `buffllog_${stamp}`,
  code: `bufflcode_${stamp}`,
};
const nothing = { inserts: 0, updates: 0, deletes: 0 };

describe("[Integration] SQLite: write buffer, state after a flush", () => {
  let conn: TestConnectionResult;
  let em: any;
  let Author: any;
  let Book: any;
  let Log: any;
  let Code: any;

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

        @Entity({ name: tables.book })
        class BookEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @Column({ type: "int", nullable: true }) pages!: number | null;
          @ManyToOne(() => AuthorEntity, (a) => a.books)
          @RelationColumn({ name: "author_id", type: "int", nullable: true })
          author!: any;
        }

        @Entity({ name: tables.log })
        class LogEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() message!: string;
          @Version() version!: number;
        }

        @Entity({ name: tables.code })
        class CodeEntity {
          @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
          @Column() label!: string;
        }

        Author = AuthorEntity;
        Book = BookEntity;
        Log = LogEntity;
        Code = CodeEntity;
        return { entities: [AuthorEntity, BookEntity, LogEntity, CodeEntity] };
      },
    );
    em = conn.em;
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  beforeEach(async () => {
    for (const t of [tables.book, tables.author, tables.log, tables.code]) {
      await em.query(`DELETE FROM "${t}"`);
    }
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const messages = async (): Promise<string[]> =>
    ((await em.query(`SELECT "message" FROM "${tables.log}" ORDER BY "id"`)) as any[]).map((r) => r.message);
  const authorName = async (id: number): Promise<string> =>
    ((await em.query(`SELECT "name" FROM "${tables.author}" WHERE "id" = ${id}`)) as any[])[0]?.name;

  describe("work that arrives while a flush runs", () => {
    it("writes what a listener persists with the next flush", async () => {
      const buf = em.buffer();
      let audited = false;
      buf.onFlushEvent("postInsert", () => {
        if (!audited) buf.persist(make(Log, { message: "audit" }));
        audited = true;
      });
      buf.persist(make(Author, { name: "a" }));

      expect(await buf.flush()).toEqual({ ...nothing, inserts: 1 });
      expect(buf.size().persists).toBe(1);
      expect(await buf.flush()).toEqual({ ...nothing, inserts: 1 });
      expect(await messages()).toEqual(["audit"]);
    });

    it.each([
      ["row by row", {}],
      ["batched", { batchInsert: true, batchUpdate: true }],
    ])("writes what a listener changes with the next flush (%s)", async (_how, options) => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const buf = em.buffer(options);
      const author = await buf.findOne(Author, { where: { id } });
      buf.onFlushEvent("postInsert", ({ instance }: any) => {
        if (!instance.message.startsWith("LOG-")) instance.message = `LOG-${instance.message}`;
        author.name = "touched";
      });
      const logs = ["1", "2"].map((message) => make(Log, { message }));
      for (const log of logs) buf.persist(log);

      await buf.flush();
      expect(await messages()).toEqual(["1", "2"]);
      expect(buf.dirty()).toEqual(expect.arrayContaining([author, ...logs]));

      expect(await buf.flush()).toEqual({ ...nothing, updates: 3 });
      expect(await messages()).toEqual(["LOG-1", "LOG-2"]);
      expect(await authorName(id)).toBe("touched");
      expect(await buf.flush()).toEqual(nothing);
    });

    it("writes a row a listener puts into a collection of a written entity", async () => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const buf = em.buffer();
      const author = await buf.findOne(Author, { where: { id }, relations: ["books"] });
      buf.onFlushEvent("preDelete", () => {
        author.books.push(make(Book, { title: "late" }));
      });
      author.name = "b";
      buf.delete(Log, { id: 0 });

      await buf.flush();
      expect(await em.count(Book)).toBe(0);
      await buf.flush();
      expect(await em.find(Book)).toMatchObject([{ title: "late", authorId: id }]);
    });

    it("keeps what is persisted while the flush runs", async () => {
      const buf = em.buffer();
      buf.persist(make(Log, { message: "first" }));
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      buf.onFlushEvent("preInsert", () => started());

      const flush = buf.flush();
      await running;
      buf.persist(make(Log, { message: "second" }));
      await flush;

      expect(await messages()).toEqual(["first"]);
      await buf.flush();
      expect(await messages()).toEqual(["first", "second"]);
    });

    it("keeps it behind the restored work when the flush fails", async () => {
      const buf = em.buffer();
      let fail = true;
      buf.onFlushEvent("postInsert", () => {
        if (!fail) return;
        fail = false;
        buf.persist(make(Log, { message: "queued" }));
        throw new Error("injected");
      });
      const log = make(Log, { message: "retried" });
      buf.persist(log);

      await expect(buf.flush()).rejects.toThrow("injected");
      expect(log.id).toBeUndefined();
      expect(buf.getState(log)).toBe("NEW");
      expect(await buf.flush()).toEqual({ ...nothing, inserts: 2 });
      expect(await messages()).toEqual(["retried", "queued"]);
    });
  });

  describe("flushes at the same time", () => {
    it("writes each row once", async () => {
      const buf = em.buffer();
      let inserted = 0;
      buf.onFlushEvent("postInsert", () => { inserted++; });
      buf.persist(make(Log, { message: "once" }));
      buf.save(Log, { message: "plain" });

      const results = await Promise.all([buf.flush(), buf.flush(), buf.flush()]);

      expect(results).toEqual([{ ...nothing, inserts: 2 }, nothing, nothing]);
      expect((await messages()).sort()).toEqual(["once", "plain"]);
      expect(inserted).toBe(1);
    });

    it("shares one auto-flush among reads", async () => {
      const onFlush = jest.fn();
      const buf = em.buffer({ autoFlush: true, onFlush });
      buf.persist(make(Log, { message: "once" }));

      const reads: any[][] = await Promise.all(Array.from({ length: 20 }, () => buf.find(Log)));

      expect(new Set(reads.map((rows) => rows.length))).toEqual(new Set([1]));
      expect(new Set(reads.map((rows) => rows[0])).size).toBe(1);
      expect(onFlush).toHaveBeenCalledTimes(1);
    });

    it("does not block a flush inside a transaction that another one waits for", async () => {
      const buf = em.buffer();
      let opened!: () => void;
      const inside = new Promise<void>((resolve) => (opened = resolve));
      buf.persist(make(Log, { message: "once" }));

      const transaction = em.transaction(async () => {
        opened();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await buf.flush();
      });
      await inside;
      await Promise.all([buf.flush(), transaction]);

      expect(await messages()).toEqual(["once"]);
    });

    it("goes on after a flush that failed", async () => {
      const buf = em.buffer();
      let fail = true;
      buf.onFlushEvent("preInsert", () => {
        if (fail) {
          fail = false;
          throw new Error("injected");
        }
      });
      buf.persist(make(Log, { message: "a" }));

      const [first, second] = await Promise.allSettled([buf.flush(), buf.flush()]);

      expect(first.status).toBe("rejected");
      expect(second).toEqual({ status: "fulfilled", value: { ...nothing, inserts: 1 } });
      expect(await messages()).toEqual(["a"]);
    });
  });

  describe("a flush called inside a flush", () => {
    it("is not started by a read under auto-flush", async () => {
      const buf = em.buffer({ flushMode: FlushMode.AUTO });
      const seen: any[][] = [];
      buf.onFlushEvent("postInsert", async () => {
        seen.push(await buf.find(Log));
      });
      const [a, b] = ["a", "b"].map((message) => make(Log, { message }));
      buf.persist(a).persist(b);

      expect(await buf.flush()).toEqual({ ...nothing, inserts: 2 });
      expect(seen).toEqual([[a], [a, b]]);
      expect(seen[1][0]).toBe(a);
      expect(buf.tracked()).toEqual([a, b]);
      expect(await messages()).toEqual(["a", "b"]);
    });

    it("does nothing and says so", async () => {
      const warn = jest.spyOn((WriteBuffer as any).logger, "warn").mockImplementation(() => undefined);
      const buf = em.buffer();
      const nested: any[] = [];
      buf.onFlushEvent("postInsert", async () => {
        nested.push(await buf.flush());
      });
      buf.persist(make(Log, { message: "a" }));

      expect(await buf.flush()).toEqual({ ...nothing, inserts: 1 });
      expect(nested).toEqual([nothing]);
      expect(warn.mock.calls.flat().join()).toContain("flush() was called by a listener");
      warn.mockRestore();
    });

    it("runs for another buffer", async () => {
      const buf = em.buffer();
      const audit = em.buffer();
      buf.onFlushEvent("postInsert", async () => {
        audit.persist(make(Log, { message: "audit" }));
        await audit.flush();
      });
      buf.persist(make(Author, { name: "a" }));

      await buf.flush();
      expect(await messages()).toEqual(["audit"]);
    });
  });

  describe("onFlush", () => {
    it("reports its error and leaves the flush as it is", async () => {
      const onFlush = jest.fn().mockImplementationOnce(() => {
        throw new Error("metrics down");
      });
      const buf = em.buffer({ onFlush });
      const log = make(Log, { message: "a" });
      buf.persist(log);

      await expect(buf.flush()).rejects.toThrow("metrics down");

      expect(log.id).toEqual(expect.any(Number));
      expect(buf.getState(log)).toBe("MANAGED");
      expect(await buf.flush()).toEqual(nothing);
      log.message = "b";
      expect(await buf.flush()).toEqual({ ...nothing, updates: 1 });
      expect(await messages()).toEqual(["b"]);
    });

    it("may flush what it queues", async () => {
      const buf: any = em.buffer({
        onFlush: async () => {
          if ((await em.count(Log)) > 1) return;
          buf.persist(make(Log, { message: "summary" }));
          await buf.flush();
        },
      });
      buf.persist(make(Log, { message: "a" }));

      await buf.flush();
      expect(await messages()).toEqual(["a", "summary"]);
    });
  });

  describe("a rollback after the flush", () => {
    const failInSavepoint = (work: () => Promise<void>): Promise<void> =>
      em
        .transaction(
          async () => {
            await work();
            throw new Error("undo");
          },
          { propagation: "NESTED" },
        )
        .catch((e: Error) => expect(e.message).toBe("undo"));

    it("of a savepoint puts back what the flush found", async () => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const removedId = (await em.save(Log, make(Log, { message: "kept" }))).id;
      const buf = em.buffer();
      const log = make(Log, { message: "new" });

      await em.transaction(async () => {
        const author = await buf.findOne(Author, { where: { id } });
        author.name = "b";
        await failInSavepoint(async () => {
          buf.persist(log);
          buf.remove(await buf.findOne(Log, { where: { id: removedId } }));
          await buf.flush();
          expect(log.id).toBeDefined();
        });

        expect(log.id).toBeUndefined();
        expect(buf.tracked()).toEqual([author]);
        expect(buf.dirty()).toEqual([author]);
        expect(await buf.findOne(Log, { where: { id: removedId } })).toMatchObject({ message: "kept" });
        // The edit is written again, and the row persisted again is new.
        buf.persist(log);
        expect(await buf.flush()).toEqual({ inserts: 1, updates: 1, deletes: 0 });
      });

      expect(await authorName(id)).toBe("b");
      expect(await messages()).toEqual(["kept", "new"]);
    });

    it("of a savepoint undoes every flush made in it", async () => {
      const buf = em.buffer();
      const log = make(Log, { message: "1" });

      await em.transaction(async () => {
        await failInSavepoint(async () => {
          buf.persist(log);
          await buf.flush();
          log.message = "2";
          await buf.flush();
          expect(log.version).toBe(2);
        });
        expect(log).toMatchObject({ message: "1" });
        expect(log.id).toBeUndefined();
        expect(log.version).toBeUndefined();
      });

      expect(await messages()).toEqual([]);
    });

    it("of the transaction keeps what was tracked before it", async () => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const buf = em.buffer();
      const log = make(Log, { message: "new" });
      let author: any;

      await expect(
        em.transaction(async () => {
          author = await buf.findOne(Author, { where: { id } });
          buf.persist(log);
          await buf.flush();
          throw new Error("undo");
        }),
      ).rejects.toThrow("undo");

      expect(log.id).toBeUndefined();
      expect(buf.tracked()).toEqual([author]);
      expect(await messages()).toEqual([]);

      author.name = "b";
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
      expect(await authorName(id)).toBe("b");
    });
  });

  it("loads a reference again when the flush that loaded it failed", async () => {
    const { id } = await em.save(Book, make(Book, { title: "t", pages: 7 }));
    const buf = em.buffer();
    const book = buf.getReference(Book, id);
    book.title = "new";
    buf.persist(make(Log, { message: "a" }));
    let fail = true;
    buf.onFlushEvent("preInsert", () => {
      if (fail) throw new Error("injected");
    });

    await expect(buf.flush()).rejects.toThrow("injected");
    expect(book.pages).toBeUndefined();

    expect(await buf.findOne(Book, { where: { id } })).toBe(book);
    expect(book).toMatchObject({ title: "new", pages: 7 });
    fail = false;
    expect(await buf.flush()).toEqual({ inserts: 1, updates: 1, deletes: 0 });
  });

  describe("bulk operations and deletes that match a row of the same flush", () => {
    it.each([
      ["kept", {}],
      ["dropped", { retainAfterFlush: false }],
    ])("updateMany() changes the instance (tracking %s)", async (_how, options) => {
      const buf = em.buffer(options);
      const log = make(Log, { message: "draft" });
      buf.persist(log);
      buf.updateMany(Log, { where: { message: "draft" }, set: { message: "live" } });

      await buf.flush();

      expect(log).toMatchObject({ message: "live", version: 2 });
      expect(await buf.flush()).toEqual(nothing);
      expect(await messages()).toEqual(["live"]);
    });

    it.each<[string, (buf: any) => void]>([
      ["deleteMany()", (buf) => buf.deleteMany(Book, { title: "tmp" })],
      ["delete()", (buf) => buf.delete(Book, { title: "tmp" })],
    ])("%s stops tracking a persisted and a cascaded row", async (_how, remove) => {
      const buf = em.buffer();
      const child = make(Book, { title: "tmp" });
      const own = make(Book, { title: "tmp" });
      const author = make(Author, { name: "a", books: [child] });
      buf.persist(author).persist(own);
      remove(buf);

      await buf.flush();

      expect(await em.count(Book)).toBe(0);
      expect(buf.tracked()).toEqual([author]);
      expect(buf.getState(own)).toBe("DETACHED");
      expect(await buf.findOne(Book, { where: { id: child.id } })).toBeNull();
    });

    it("puts the row back in the queue when the flush fails after it", async () => {
      const buf = em.buffer();
      const book = make(Book, { title: "t" });
      const author = make(Author, { name: "a", books: [book] });
      buf.persist(author);
      buf.delete(Log, { id: 0 });
      let fail = true;
      buf.onFlushEvent("preDelete", () => {
        if (fail) throw new Error("injected");
      });

      await expect(buf.flush()).rejects.toThrow("injected");
      expect([author.id, book.id]).toEqual([undefined, undefined]);
      expect(buf.tracked()).toEqual([]);
      expect(buf.size().identityMap).toBe(0);

      fail = false;
      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 1 });
      expect(await em.find(Book)).toMatchObject([{ title: "t", authorId: author.id }]);
    });

    it("deletes a row that was persisted again under its key", async () => {
      await em.save(Code, make(Code, { code: "k", label: "old" }));
      const buf = em.buffer();
      buf.delete(Code, { code: "k" });
      const again = make(Code, { code: "k", label: "new" });
      buf.persist(again);

      await buf.flush();

      // Deletes run last.
      expect(await em.count(Code)).toBe(0);
      expect(await buf.findOne(Code, { where: { code: "k" } })).toBeNull();
    });
  });

  it("writes nothing when a persisted instance takes the key of a tracked one", async () => {
    await em.save(Code, make(Code, { code: "k", label: "old" }));
    const buf = em.buffer();
    const tracked = await buf.findOne(Code, { where: { code: "k" } });
    const log = make(Log, { message: "a" });
    const second = make(Code, { code: "new", label: "second" });
    buf.persist(log).persist(second);
    second.code = "k";

    await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_BUFFER_IDENTITY_CONFLICT" });

    expect(await messages()).toEqual([]);
    expect(await em.find(Code)).toMatchObject([{ label: "old" }]);
    expect(buf.tracked()).toEqual([tracked]);
    expect(log.id).toBeUndefined();

    second.code = "free";
    expect(await buf.flush()).toEqual({ ...nothing, inserts: 2 });
  });

  describe("a read by key that triggers an auto-flush", () => {
    it.each<[string, (buf: any, id: number) => void]>([
      ["delete()", (buf, id) => buf.delete(Author, { id })],
      ["deleteMany()", (buf) => buf.deleteMany(Author, { name: { in: ["a"] } })],
    ])("does not find a row %s removed", async (_how, remove) => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const buf = em.buffer({ autoFlush: true });
      await buf.findOne(Author, { where: { id } });
      remove(buf, id);

      expect(await buf.findOne(Author, { where: { id } })).toBeNull();
    });

    it("returns what updateMany() wrote", async () => {
      const { id } = await em.save(Author, make(Author, { name: "a" }));
      const buf = em.buffer({ autoFlush: true });
      await buf.findOne(Author, { where: { id } });
      buf.updateMany(Author, { where: { name: { in: ["a"] } }, set: { name: "z" } });

      const author = await buf.findOne(Author, { where: { id } });

      expect(author.name).toBe("z");
      expect(buf.tracked()).toEqual([author]);
    });
  });
});
