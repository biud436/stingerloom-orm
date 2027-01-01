/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A pessimistic lock taken through a write buffer: the entity holds what the
 * locked row holds, even when the buffer loaded it before somebody else
 * changed the row. SQLite has no row locks.
 */
import "reflect-metadata";
import {
  Column, DiscriminatorColumn, DiscriminatorValue, Entity, Inheritance, LockMode, ManyToOne, OneToMany, OrmErrorCode,
  PrimaryGeneratedColumn, RelationColumn, Version,
} from "../../src";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./helpers/test-connection";
import { getTestDrivers } from "./helpers/driver-config";

const TABLES = ["blk_account", "blk_document", "blk_media", "blk_owner"];

function defineEntities() {
  @Entity({ name: "blk_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @OneToMany(() => Account, { mappedBy: "owner" }) accounts!: Account[];
  }

  @Entity({ name: "blk_account" })
  class Account {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @Column({ type: "int" }) balance!: number;
    @ManyToOne(() => Owner, (owner: Owner) => owner.accounts)
    @RelationColumn({ name: "owner_id", type: "int", nullable: true })
    owner!: any;
  }

  @Entity({ name: "blk_document" })
  class Document {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "int" }) views!: number;
    @Version() version!: number;
  }

  @Entity({ name: "blk_media" })
  @Inheritance({ strategy: "SINGLE_TABLE" })
  @DiscriminatorColumn({ name: "kind" })
  class Media {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
  }

  @Entity()
  @DiscriminatorValue("book")
  class Book extends Media {
    @Column({ type: "int", nullable: true }) pages!: number;
  }

  return { Owner, Account, Document, Media, Book };
}

for (const { label, options } of getTestDrivers()) {
  describe(`[Integration] ${label}: write buffer and pessimistic locks`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;
    const lock = LockMode.PESSIMISTIC_WRITE;

    const make = <T extends object>(type: new () => T, data: Partial<T>): T => Object.assign(new type(), data);
    const account = async (data: object = {}): Promise<number> =>
      (await em.save(E.Account, make(E.Account, { name: "a", balance: 100, ...data }))).id;

    beforeAll(async () => {
      conn = await createTestConnection({ ...options, synchronize: true, logging: false }, () => {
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

    const reads: Array<[string, (buf: any, type: any, id: number) => Promise<any>]> = [
      ["findOne()", (buf, type, id) => buf.findOne(type, { where: { id }, lock })],
      ["find()", async (buf, type, id) => (await buf.find(type, { where: { id }, lock }))[0]],
    ];

    describe.each(reads)("%s with a lock", (_name, read) => {
      it("gives a tracked entity what the row holds now", async () => {
        const id = await account();
        const buf = em.buffer();
        const before = await buf.findOne(E.Account, { where: { id } });
        await em.query("UPDATE blk_account SET balance = 50");

        await em.transaction(async () => {
          const row = await read(buf, E.Account, id);
          expect(row).toBe(before);
          row.balance -= 30;
          await buf.flush();
        });

        expect((await em.findOne(E.Account, { where: { id } })).balance).toBe(20);
      });

      it("keeps the changes that are not saved yet", async () => {
        const id = await account();
        const buf = em.buffer();
        const row = await buf.findOne(E.Account, { where: { id } });
        row.name = "mine";
        await em.query("UPDATE blk_account SET balance = 50, name = 'theirs'");

        await em.transaction(async () => {
          await read(buf, E.Account, id);
          expect(row).toMatchObject({ name: "mine", balance: 50 });
          await buf.flush();
        });

        expect(await em.findOne(E.Account, { where: { id } })).toMatchObject({ name: "mine", balance: 50 });
      });

      it("writes an entity whose version somebody else raised before the lock", async () => {
        const { id } = await em.save(E.Document, make(E.Document, { title: "a", views: 1 }));
        const buf = em.buffer();
        await buf.findOne(E.Document, { where: { id } });
        await em.query("UPDATE blk_document SET views = 5, version = version + 1");

        await em.transaction(async () => {
          const row = await read(buf, E.Document, id);
          row.views += 1;
          await buf.flush();
        });

        expect((await em.findOne(E.Document, { where: { id } })).views).toBe(6);
      });

      it("still refuses a change made before somebody else raised the version", async () => {
        const { id } = await em.save(E.Document, make(E.Document, { title: "a", views: 1 }));
        const buf = em.buffer();
        const row = await buf.findOne(E.Document, { where: { id } });
        row.views += 1;
        await em.query("UPDATE blk_document SET views = 5, version = version + 1");

        await expect(
          em.transaction(async () => {
            await read(buf, E.Document, id);
            await buf.flush();
          }),
        ).rejects.toMatchObject({ code: OrmErrorCode.OPTIMISTIC_LOCK_FAILED });
      });

      it("drops a loaded relation that the row no longer names", async () => {
        const [a, b] = [await em.save(E.Owner, { name: "a" }), await em.save(E.Owner, { name: "b" })];
        const id = await account({ owner: a.id });
        const buf = em.buffer();
        const row = await buf.findOne(E.Account, { where: { id }, relations: ["owner"] });
        await em.query(`UPDATE blk_account SET owner_id = ${b.id}`);

        await em.transaction(async () => {
          await read(buf, E.Account, id);
          row.balance = 1;
          await buf.flush();
        });

        expect((await row.owner).name).toBe("b");
        expect(await em.query("SELECT balance, owner_id FROM blk_account")).toEqual([{ balance: 1, owner_id: b.id }]);
      });

      it("keeps a relation that was changed and not saved yet", async () => {
        const [a, b, c] = await Promise.all(["a", "b", "c"].map((name) => em.save(E.Owner, { name })));
        const id = await account({ owner: a.id });
        const buf = em.buffer();
        const row = await buf.findOne(E.Account, { where: { id }, relations: ["owner"] });
        row.owner = await buf.findOne(E.Owner, { where: { id: c.id } });
        await em.query(`UPDATE blk_account SET owner_id = ${b.id}`);

        await em.transaction(async () => {
          await read(buf, E.Account, id);
          await buf.flush();
        });

        expect((await em.query("SELECT owner_id FROM blk_account"))[0].owner_id).toBe(c.id);
      });
    });

    it("gives a tracked entity the columns that a read with a select gives", async () => {
      const id = await account();
      const buf = em.buffer();
      const row = await buf.findOne(E.Account, { where: { id } });
      await em.query("UPDATE blk_account SET balance = 50, name = 'theirs'");

      await em.transaction(async () => {
        await buf.findOne(E.Account, { where: { id }, select: ["id", "balance"], lock });
        row.balance -= 30;
        await buf.flush();
      });

      expect(await em.findOne(E.Account, { where: { id } })).toMatchObject({ name: "theirs", balance: 20 });
    });

    it("gives an entity of a subclass its own columns when the read names the base class", async () => {
      const { id } = await em.save(E.Book, make(E.Book, { title: "a", pages: 10 }));
      const buf = em.buffer();
      const book = await buf.findOne(E.Book, { where: { id } });
      await em.query("UPDATE blk_media SET title = 'theirs', pages = 20");

      await em.transaction(async () => {
        expect(await buf.findOne(E.Media, { where: { id }, lock })).toBe(book);
        book.pages += 1;
        await buf.flush();
      });

      expect(book.title).toBe("theirs");
      expect((await em.query("SELECT pages FROM blk_media"))[0].pages).toBe(21);
    });

    it("loses no update between two buffers that lock the row in a transaction", async () => {
      const id = await account();
      const withdraw = (amount: number): Promise<void> =>
        em.transaction(async () => {
          const buf = em.buffer();
          const row = await buf.findOne(E.Account, { where: { id }, lock });
          row.balance -= amount;
          await buf.flush();
        });

      await Promise.all([withdraw(50), withdraw(30)]);

      expect((await em.findOne(E.Account, { where: { id } })).balance).toBe(20);
    });
  });
}
