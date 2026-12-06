/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * saveMany() over rows that already exist, on real servers
 * (MySQL/MariaDB + PostgreSQL).
 *
 * The rows are written with batched `UPDATE ... SET col = CASE key WHEN ?
 * THEN ? ... ELSE col END` statements. PostgreSQL infers each bound value's
 * type from the CASE (the ELSE branch is the column), so JSON, boolean,
 * timestamp, enum and NULL values are pinned here. PostgreSQL also reads the
 * rows back from RETURNING, while MySQL counts the affected rows and probes
 * which row was not written.
 *
 * SQLite mirror: __tests__/integration/sqlite/save-many-batch-update.test.ts
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { qi } from "./helpers/driver-helpers";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Version,
  UpdateTimestamp,
  EntityNotFoundError,
  OptimisticLockError,
} from "../../src";
import { DatabaseClient } from "../../src/DatabaseClient";

describe.each(getTestDrivers())(
  "[Integration] $label: saveMany() over existing rows",
  ({ type, options }: TestDriverConfig) => {
    const suffix = String(Date.now()).slice(-7);
    const itemTable = `smbu_item_${suffix}`;
    const docTable = `smbu_doc_${suffix}`;
    const codeTable = `smbu_code_${suffix}`;
    const enumName = `${itemTable}_tier`;
    let conn: TestConnectionResult;
    let Item: new () => any;
    let Doc: new () => any;
    let Code: new () => any;

    beforeAll(async () => {
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: itemTable })
          class SmbuItem {
            @PrimaryGeneratedColumn() id!: number;
            @Column() itemName!: string;
            @Column({ type: "int", nullable: true }) stockCount?: number | null;
            @Column({ type: "boolean", default: false }) active!: boolean;
            @Column({ type: "json", nullable: true }) meta?: Record<string, unknown> | null;
            @Column({ type: "datetime", nullable: true }) seenAt?: Date | null;
            @Column({ type: "enum", enumValues: ["basic", "pro"], enumName, nullable: true } as any)
            tier?: string | null;
          }
          @Entity({ name: docTable })
          class SmbuDoc {
            @PrimaryGeneratedColumn() id!: number;
            @Column() title!: string;
            @Version() version!: number;
            @UpdateTimestamp() updatedAt!: Date;
          }
          @Entity({ name: codeTable })
          class SmbuCode {
            @PrimaryColumn({ type: "varchar", length: 20 }) code!: string;
            @Column() label!: string;
          }
          Item = SmbuItem;
          Doc = SmbuDoc;
          Code = SmbuCode;
          return { entities: [SmbuItem, SmbuDoc, SmbuCode] };
        },
      );
    }, 60000);

    afterAll(async () => {
      for (const table of [itemTable, docTable, codeTable]) {
        try {
          await dropTestTable(table);
        } catch {
          // ignore
        }
      }
      if (type === "postgres") {
        try {
          await rawQuery(`DROP TYPE IF EXISTS "${enumName}"`);
        } catch {
          // ignore
        }
      }
      if (conn) await conn.cleanup();
    }, 30000);

    beforeEach(async () => {
      for (const table of [itemTable, docTable, codeTable]) {
        await rawQuery(`DELETE FROM ${qi(type, table)}`);
      }
    });

    function countUpdates(spy: jest.SpyInstance, table: string): number {
      return spy.mock.calls.filter((call) => {
        const q = call[0] as any;
        const text: string = typeof q === "string" ? q : q?.sql ?? q?.text ?? "";
        return /^\s*UPDATE\b/i.test(text) && text.includes(table);
      }).length;
    }

    it("writes every column type with one UPDATE and reads the rows back", async () => {
      const a = await conn.em.save(Item, { itemName: "a", stockCount: 1 });
      const b = await conn.em.save(Item, { itemName: "b", stockCount: 2, tier: "basic" });
      const seenAt = new Date("2026-03-04T05:06:07.000Z");
      const spy = jest.spyOn(DatabaseClient.getInstance().getConnection(), "query");

      let saved: any[];
      try {
        saved = await conn.em.saveMany(Item, [
          { id: b.id, itemName: "b2", active: true, meta: { k: [1, 2] }, seenAt, tier: "pro" },
          { id: a.id, itemName: "a2", stockCount: null, meta: { k: "x" } },
        ]);
        expect(countUpdates(spy, itemTable)).toBe(1);
      } finally {
        spy.mockRestore();
      }

      expect(saved.map((row) => row.id)).toEqual([b.id, a.id]);
      const stored: any[] = await conn.em.find(Item, { orderBy: { id: "ASC" } } as any);
      expect(stored[0]).toMatchObject({
        itemName: "a2",
        stockCount: null,
        active: false,
        meta: { k: "x" },
        tier: null,
      });
      expect(stored[1]).toMatchObject({
        itemName: "b2",
        stockCount: 2,
        active: true,
        meta: { k: [1, 2] },
        tier: "pro",
      });
      expect(new Date(stored[1].seenAt).getTime()).toBe(seenAt.getTime());
    });

    it("accepts rows whose values are unchanged", async () => {
      const a = await conn.em.save(Item, { itemName: "a" });
      const b = await conn.em.save(Item, { itemName: "b" });

      await expect(
        conn.em.saveMany(Item, [
          { id: a.id, itemName: "a" },
          { id: b.id, itemName: "b" },
        ]),
      ).resolves.toHaveLength(2);
    });

    it("fails like save() when a key names no row, and writes nothing", async () => {
      const a = await conn.em.save(Item, { itemName: "a" });

      await expect(
        conn.em.saveMany(Item, [
          { id: a.id, itemName: "a2" },
          { id: a.id + 1000, itemName: "ghost" },
        ]),
      ).rejects.toBeInstanceOf(EntityNotFoundError);

      const stored: any = await conn.em.findOne(Item, { where: { id: a.id } } as any);
      expect(stored.itemName).toBe("a");
    });

    it("bumps each version and rejects the stale one, writing nothing", async () => {
      const d1 = await conn.em.save(Doc, { title: "one" });
      const d2 = await conn.em.save(Doc, { title: "two" });

      const bumped = await conn.em.saveMany(Doc, [
        { id: d1.id, title: "one2", version: 1 },
        { id: d2.id, title: "two2", version: 1 },
      ]);
      expect(bumped.map((row: any) => row.version)).toEqual([2, 2]);

      await conn.em.save(Doc, { id: d2.id, title: "two-elsewhere", version: 2 });
      const attempt = conn.em.saveMany(Doc, [
        { id: d1.id, title: "one3", version: 2 },
        { id: d2.id, title: "two3", version: 2 },
      ]);
      await expect(attempt).rejects.toBeInstanceOf(OptimisticLockError);

      const stored: any[] = await conn.em.find(Doc, { orderBy: { id: "ASC" } } as any);
      expect(stored.map((row) => [row.title, row.version])).toEqual([
        ["one2", 2],
        ["two-elsewhere", 3],
      ]);
    });

    it("probes caller-chosen keys, then batches when every row exists", async () => {
      await conn.em.save(Code, { code: "a", label: "A" });
      await conn.em.save(Code, { code: "b", label: "B" });

      const saved = await conn.em.saveMany(Code, [
        { code: "b", label: "B2" },
        { code: "a", label: "A2" },
      ]);

      expect(saved.map((row: any) => [row.code, row.label])).toEqual([
        ["b", "B2"],
        ["a", "A2"],
      ]);
    });
  },
);
