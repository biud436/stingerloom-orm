/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A write buffer inside a transaction that the caller opened: a flush that
 * fails there leaves none of its rows, whether or not the caller goes on, and
 * a rollback takes back what the buffer read and wrote in it.
 */
import "reflect-metadata";
import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn, UniqueIndex, Version } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const TABLES = ["brb_user", "brb_note", "brb_tag"];

function defineEntities() {
  @Entity({ name: "brb_user" })
  @UniqueIndex(["email"])
  class User {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) email!: string;
    @Column({ type: "int", nullable: true }) age!: number | null;
  }

  @Entity({ name: "brb_note" })
  class Note {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) text!: string;
    @Column({ type: "int" }) stars!: number;
    @Version() version!: number;
  }

  @Entity({ name: "brb_tag" })
  class Tag {
    @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
    @Column({ type: "varchar", length: 40 }) label!: string;
  }

  return { User, Note, Tag };
}

export function defineBufferRollbackSuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: write buffer in a transaction that rolls back`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const user = (email: string) => make(E.User, { email, age: 1 });
    const note = (text: string) => make(E.Note, { text, stars: 1 });
    const byId = (id: unknown) => ({ where: { id } });
    const emails = async () => (await em.find(E.User, { orderBy: { id: "ASC" } })).map((u: any) => u.email);

    /** Runs `work` in a transaction, or in a savepoint of the open one, and rolls it back. */
    const rolledBack = async (work: () => Promise<unknown>, options?: object) => {
      const undo = new Error("undo");
      await expect(
        em.transaction(async () => {
          await work();
          throw undo;
        }, options),
      ).rejects.toBe(undo);
    };
    const inSavepoint = { propagation: "NESTED" };

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);

    afterAll(async () => {
      if (!conn) return;
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
    });

    beforeEach(async () => {
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
    });

    describe("a flush that fails", () => {
      it("leaves none of its rows when the caller goes on with the transaction", async () => {
        await em.save(E.User, user("taken"));
        const buf = em.buffer();
        const first = user("first");
        const second = user("taken");

        await em.transaction(async () => {
          await em.save(E.User, user("before"));
          buf.persist(first);
          buf.persist(second);
          await expect(buf.flush()).rejects.toThrow();

          expect(first.id).toBeUndefined();
          expect(await emails()).toEqual(["taken", "before"]);

          // The queues are kept, so the same work goes through once corrected.
          second.email = "second";
          expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 0 });
        });

        expect(await emails()).toEqual(["taken", "before", "first", "second"]);
      });

      it("takes back an update, and keeps it pending", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const buf = em.buffer();
        let fail = true;
        buf.onFlushEvent("postUpdate", () => {
          if (fail) throw new Error("injected");
        });

        await em.transaction(async () => {
          const loaded = await buf.findOne(E.Note, byId(id));
          loaded.text = "b";
          await expect(buf.flush()).rejects.toThrow("injected");
          expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "a", version: 1 });

          fail = false;
          expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
        });

        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "b", version: 2 });
      });

      it("takes back what another buffer flushed in one of its listeners", async () => {
        const outer = em.buffer();
        const inner = em.buffer();
        const audit = note("audit");
        outer.onFlushEvent("postInsert", async () => {
          inner.persist(audit);
          await inner.flush();
          throw new Error("injected");
        });

        await em.transaction(async () => {
          outer.persist(user("a"));
          await expect(outer.flush()).rejects.toThrow("injected");
        });

        expect(audit.id).toBeUndefined();
        expect(inner.tracked()).toEqual([]);
        expect(await emails()).toEqual([]);
        expect(await em.count(E.Note)).toBe(0);
      });
    });

    describe("an entity read in a transaction that is rolled back", () => {
      it("is read again by findOne() and find()", async () => {
        const { id } = await em.save(E.User, user("old"));
        for (const read of [
          (buf: any) => buf.findOne(E.User, byId(id)),
          async (buf: any) => (await buf.find(E.User, byId(id)))[0],
        ]) {
          const buf = em.buffer();
          let loaded: any;
          await rolledBack(async () => {
            await em.update(E.User, { id }, { email: "undone" });
            loaded = await buf.findOne(E.User, byId(id));
            expect(loaded.email).toBe("undone");
          });

          expect(await read(buf)).toBe(loaded);
          expect(loaded.email).toBe("old");
        }
      });

      it("writes the value that the rollback took back", async () => {
        const { id } = await em.save(E.User, user("old"));
        const buf = em.buffer();
        const attempt = async (fail: boolean) => {
          await em.transaction(async () => {
            const loaded = await buf.findOne(E.User, byId(id));
            if (fail) {
              await em.update(E.User, { id }, { email: "new" });
              await buf.refresh(loaded);
              throw new Error("undo");
            }
            loaded.email = "new";
            await buf.flush();
          });
        };

        await expect(attempt(true)).rejects.toThrow("undo");
        await attempt(false);

        expect(await emails()).toEqual(["new"]);
      });

      it("keeps the changes made to it since", async () => {
        const { id } = await em.save(E.User, user("old"));
        const buf = em.buffer();
        let loaded: any;
        await rolledBack(async () => {
          await em.update(E.User, { id }, { email: "undone" });
          loaded = await buf.findOne(E.User, byId(id));
        });
        loaded.age = 9;

        expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
        expect(loaded).toMatchObject({ email: "old", age: 9 });
        expect(await em.findOne(E.User, byId(id))).toMatchObject({ email: "old", age: 9 });
      });

      it("is gone when the transaction had inserted its row", async () => {
        const buf = em.buffer();
        let loaded: any;
        await rolledBack(async () => {
          const { id } = await em.save(E.User, user("undone"));
          loaded = await buf.findOne(E.User, byId(id));
        });

        expect(await buf.findOne(E.User, byId(loaded.id))).toBeNull();
        loaded.age = 2;
        await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_ENTITY_NOT_FOUND" });
      });

      it("still fails the flush when another writer changed the row meanwhile", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const buf = em.buffer();
        let loaded: any;
        await rolledBack(async () => {
          loaded = await buf.findOne(E.Note, byId(id));
        });
        loaded.stars = 5;
        await em.save(E.Note, { id, text: "theirs", version: 1 });

        await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_OPTIMISTIC_LOCK_FAILED" });
        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "theirs", stars: 1 });
      });
    });

    // The buffer does not depend on which of the two takes its flush back.
    describe.each([
      ["a savepoint", inSavepoint],
      ["a whole transaction", undefined],
    ])("%s rolled back after a flush in it", (_, options) => {
      /** Runs `work` around the rollback: in the transaction of the savepoint, or in none. */
      const around = (work: () => Promise<void>): Promise<void> => (options ? em.transaction(work) : work());

      it("keeps track of what was read after the flush", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const buf = em.buffer();
        await around(async () => {
          let loaded: any;
          await rolledBack(async () => {
            buf.persist(user("undone"));
            await buf.flush();
            await em.update(E.Note, { id }, { stars: 7 });
            loaded = await buf.findOne(E.Note, byId(id));
          }, options);

          expect(buf.tracked()).toEqual([loaded]);
          loaded.text = "b";
          await buf.flush();
          expect(loaded).toMatchObject({ text: "b", stars: 1 });
        });

        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "b", stars: 1 });
        expect(await emails()).toEqual([]);
      });

      it("keeps the DELETE queued after the flush, and the changes from before it", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const buf = em.buffer();
        const loaded: any = await buf.findOne(E.Note, byId(id));
        loaded.text = "b";

        await around(async () => {
          await rolledBack(async () => {
            await buf.flush();
            buf.remove(loaded);
          }, options);

          expect(buf.tracked()).toEqual([]);
          expect(buf.size().deletes).toBe(1);

          // Persisted again, it has the change that the rollback took back.
          buf.persist(loaded);
          expect(buf.dirty()).toEqual([loaded]);
          await buf.flush();
        });

        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "b", version: 2 });
      });

      it("writes a change made after the rollback", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const other = await em.save(E.Note, note("other"));
        const buf = em.buffer();
        const loaded: any = await buf.findOne(E.Note, byId(id));
        const untouched: any = await buf.findOne(E.Note, byId(other.id));

        await around(async () => {
          await rolledBack(async () => {
            loaded.text = "b";
            await buf.flush();
          }, options);

          expect(buf.dirty()).toEqual([loaded]);
          loaded.stars = 2;
          untouched.stars = 3;
          expect(await buf.flush()).toEqual({ inserts: 0, updates: 2, deletes: 0 });
        });

        expect(loaded.version).toBe(2);
        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "b", stars: 2, version: 2 });
        expect(await em.findOne(E.Note, byId(other.id))).toMatchObject({ text: "other", stars: 3, version: 2 });
      });

      it("takes back every flush of it, newest first", async () => {
        const { id } = await em.save(E.Note, note("a"));
        const buf = em.buffer();
        const loaded: any = await buf.findOne(E.Note, byId(id));
        const added = user("undone");

        await around(async () => {
          await rolledBack(async () => {
            loaded.text = "b";
            await buf.flush();
            loaded.text = "c";
            buf.persist(added);
            await buf.flush();
            expect(loaded.version).toBe(3);
          }, options);

          expect(loaded).toMatchObject({ text: "b", version: 1 });
          expect(added.id).toBeUndefined();
          expect(buf.tracked()).toEqual([loaded]);
          await buf.flush();
        });

        expect(await em.findOne(E.Note, byId(id))).toMatchObject({ text: "b", version: 2 });
        expect(await emails()).toEqual([]);
      });

      it("drops the DELETE of a row that the flush had inserted", async () => {
        const buf = em.buffer();
        const added = user("undone");
        await around(async () => {
          await rolledBack(async () => {
            buf.persist(added);
            await buf.flush();
            buf.remove(added);
          }, options);
          expect(added.id).toBeUndefined();
          expect(buf.size().deletes).toBe(0);

          buf.persist(added);
          await buf.flush();
        });

        expect(await emails()).toEqual(["undone"]);
      });

      it("holds one object for a row that was read again under the same key", async () => {
        await em.save(E.Tag, make(E.Tag, { code: "t", label: "old" }));
        const buf = em.buffer();
        const old = await buf.findOne(E.Tag, { where: { code: "t" } });

        await around(async () => {
          await rolledBack(async () => {
            buf.delete(E.Tag, { code: "t" });
            await buf.flush();
            await em.save(E.Tag, make(E.Tag, { code: "t", label: "undone" }));
            const other = await buf.findOne(E.Tag, { where: { code: "t" } });
            expect(other).not.toBe(old);
          }, options);

          expect(buf.tracked()).toEqual([old]);
          expect(await buf.findOne(E.Tag, { where: { code: "t" } })).toBe(old);
          expect(old.label).toBe("old");
        });
      });
    });
  });
}
