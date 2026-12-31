/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What a write buffer knows after a flush is what the database holds
 * (MySQL/MariaDB + PostgreSQL). Flushes on a connection pool really overlap
 * here, and another connection changes the rows between a read and a flush.
 *
 * SQLite: __tests__/integration/sqlite/buffer-flush-lifecycle.test.ts and
 * buffer-refresh-merge-relations.test.ts
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  RelationColumn,
  Version,
} from "../../src";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const INTEGRATION = process.env.INTEGRATION_TEST === "true";
const drivers = INTEGRATION ? getTestDrivers() : [];

/** Referencing tables before the ones they reference, so DROP never trips a constraint. */
const TABLES = ["bfst_post", "bfst_author"];
const nothing = { inserts: 0, updates: 0, deletes: 0 };

describe.each(drivers)(
  "[Integration][$label] WriteBuffer state after a flush",
  ({ type, options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    let em: any;
    const q = (name: string) => (type === "mysql" ? `\`${name}\`` : `"${name}"`);

    // createTestConnection() clears the scanned metadata, so the classes are
    // declared inside its factory.
    function defineEntities() {
      @Entity({ name: "bfst_author" })
      class Author {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 40 }) name!: string;
      }

      @Entity({ name: "bfst_post" })
      class Post {
        @PrimaryGeneratedColumn() id!: number;
        @Column({ type: "varchar", length: 40 }) title!: string;
        @Version() version!: number;
        @ManyToOne(() => Author, (a: Author) => a.id)
        @RelationColumn({ name: "author_id", type: "int", nullable: true })
        author!: any;
      }

      return { Author, Post };
    }
    let E: ReturnType<typeof defineEntities>;
    let a: any;
    let b: any;

    async function dropAll(): Promise<void> {
      for (const table of TABLES) await dropTestTable(table);
    }

    const post = (values: Record<string, unknown>): any => Object.assign(new E.Post(), values);
    const titles = async (): Promise<string[]> =>
      ((await em.find(E.Post, { orderBy: { id: "ASC" } })) as any[]).map((p) => p.title);
    const authorIdOf = async (id: number): Promise<number | null> =>
      ((await em.findOne(E.Post, { where: { id } })) as any).authorId ?? null;

    beforeAll(async () => {
      const cleanup = await createTestConnection(
        { ...options, synchronize: false, logging: false },
        () => ({ entities: [] }),
      );
      await dropAll();
      await cleanup.cleanup();

      conn = await createTestConnection(
        {
          ...options,
          synchronize: { mode: true, continueOnError: false },
          logging: false,
          plugins: [bufferPlugin()],
        } as any,
        () => {
          E = defineEntities();
          return { entities: Object.values(E) };
        },
      );
      em = conn.em;
      a = await em.save(E.Author, Object.assign(new E.Author(), { name: "a" }));
      b = await em.save(E.Author, Object.assign(new E.Author(), { name: "b" }));
    }, 60000);

    beforeEach(async () => {
      await rawQuery(`DELETE FROM ${q("bfst_post")}`);
    });

    afterAll(async () => {
      await dropAll().catch(() => undefined);
      await conn.cleanup();
    });

    it("writes each row once when flushes overlap", async () => {
      const buf = em.buffer();
      buf.persist(post({ title: "once" }));

      const results = await Promise.all([buf.flush(), buf.flush(), buf.flush()]);

      // The flush whose connection is ready first writes, whichever was called first.
      expect(results.filter((result) => result.inserts > 0)).toEqual([{ ...nothing, inserts: 1 }]);
      expect(results.filter((result) => result.inserts === 0)).toEqual([nothing, nothing]);
      expect(await titles()).toEqual(["once"]);
    });

    it("shares one auto-flush among reads on several connections", async () => {
      const onFlush = jest.fn();
      const buf = em.buffer({ autoFlush: true, onFlush });
      buf.persist(post({ title: "once" }));

      const reads: any[][] = await Promise.all(Array.from({ length: 20 }, () => buf.find(E.Post)));

      expect(reads.map((rows) => rows.length)).toEqual(Array(20).fill(1));
      expect(onFlush).toHaveBeenCalledTimes(1);
    });

    it("finishes a flush inside a transaction and one outside it", async () => {
      const buf = em.buffer();
      let opened!: () => void;
      const inside = new Promise<void>((resolve) => (opened = resolve));
      buf.persist(post({ title: "once" }));

      const transaction = em.transaction(async () => {
        opened();
        await buf.flush();
      });
      await inside;
      await Promise.all([buf.flush(), transaction]);

      expect(await titles()).toEqual(["once"]);
    });

    it("writes what a listener queued and changed with the next flush", async () => {
      const buf = em.buffer();
      let queued = false;
      buf.onFlushEvent("postInsert", ({ instance }: any) => {
        if (queued) return;
        queued = true;
        instance.title = "changed";
        buf.persist(post({ title: "queued" }));
      });
      buf.persist(post({ title: "first" }));

      await buf.flush();
      expect(await titles()).toEqual(["first"]);
      expect(await buf.flush()).toEqual({ ...nothing, inserts: 1, updates: 1 });
      expect(await titles()).toEqual(["changed", "queued"]);
    });

    it("goes back to the state before the flush when its savepoint is rolled back", async () => {
      const kept = await em.save(E.Post, post({ title: "kept" }));
      const buf = em.buffer();
      const added = post({ title: "added" });

      await em.transaction(async () => {
        const loaded = await buf.findOne(E.Post, { where: { id: kept.id } });
        loaded.title = "edited";
        await em
          .transaction(
            async () => {
              buf.persist(added);
              await buf.flush();
              expect(loaded.version).toBe(2);
              throw new Error("undo");
            },
            { propagation: "NESTED" },
          )
          .catch((e: Error) => expect(e.message).toBe("undo"));

        expect(added.id).toBeUndefined();
        expect(loaded.version).toBe(1);
        expect(buf.dirty()).toEqual([loaded]);
        buf.persist(added);
        expect(await buf.flush()).toEqual({ ...nothing, inserts: 1, updates: 1 });
      });

      expect(await titles()).toEqual(["edited", "added"]);
    });

    it("keeps the state of a committed flush when onFlush throws", async () => {
      const onFlush = jest.fn().mockImplementationOnce(() => {
        throw new Error("metrics down");
      });
      const buf = em.buffer({ onFlush });
      const added = post({ title: "t" });
      buf.persist(added);

      await expect(buf.flush()).rejects.toThrow("metrics down");
      added.title = "u";

      expect(await buf.flush()).toEqual({ ...nothing, updates: 1 });
      expect(await titles()).toEqual(["u"]);
    });

    it("refresh() takes the relation another connection changed", async () => {
      const { id } = await em.save(E.Post, post({ title: "t", author: a }));
      const buf = em.buffer();
      const loaded = await buf.findOne(E.Post, { where: { id }, relations: ["author"] });
      await rawQuery(`UPDATE ${q("bfst_post")} SET ${q("author_id")} = ${b.id} WHERE ${q("id")} = ${id}`);

      await buf.refresh(loaded);

      expect(loaded.author.name).toBe("b");
      expect(await buf.flush()).toEqual(nothing);
      expect(await authorIdOf(id)).toBe(b.id);
    });

    it("merge() writes a changed and a cleared relation", async () => {
      const { id } = await em.save(E.Post, post({ title: "t", author: a }));
      for (const author of [b, null]) {
        const buf = em.buffer();
        const { version } = await buf.findOne(E.Post, { where: { id }, relations: ["author"] });
        buf.merge(post({ id, title: "t", version, author }));
        await buf.flush();
        expect(await authorIdOf(id)).toBe(author?.id ?? null);
      }
    });
  },
);
