/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `cascade` on `@ManyToMany` links the rows save() is given, inserting the
 * new ones first (MySQL/MariaDB + PostgreSQL). It only adds links.
 *
 * SQLite, the inverse side, saveMany(), rollback and the warning without
 * cascade: __tests__/integration/sqlite/many-to-many-cascade.test.ts
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { Entity, Column, PrimaryGeneratedColumn, ManyToMany } from "../../src";

describe.each(getTestDrivers())(
  "[Integration] $label: @ManyToMany cascade",
  ({ type, options }: TestDriverConfig) => {
    const suffix = String(Date.now()).slice(-7);
    const tables = {
      tag: `mmcd_tag_${suffix}`,
      post: `mmcd_post_${suffix}`,
      link: `mmcd_post_tag_${suffix}`,
    };
    const q = (name: string) => (type === "postgres" ? `"${name}"` : `\`${name}\``);
    let conn: TestConnectionResult;
    let Tag: any;
    let Post: any;

    beforeAll(async () => {
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: tables.tag })
          class MmcdTag {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) label!: string;
          }
          @Entity({ name: tables.post })
          class MmcdPost {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) title!: string;
            @ManyToMany(() => MmcdTag, {
              cascade: true,
              joinTable: { name: tables.link, joinColumn: "post_id", inverseJoinColumn: "tag_id" },
            })
            tags!: MmcdTag[];
          }
          Tag = MmcdTag;
          Post = MmcdPost;
          return { entities: [MmcdTag, MmcdPost] };
        },
      );
    }, 60000);

    afterAll(async () => {
      for (const table of [tables.link, tables.post, tables.tag]) {
        await dropTestTable(table);
      }
      await conn.cleanup();
    }, 30000);

    beforeEach(async () => {
      for (const table of [tables.link, tables.post, tables.tag]) {
        await rawQuery(`DELETE FROM ${q(table)}`);
      }
    });

    // The entities are declared in the factory, so calls go through an
    // untyped view.
    const db = (): any => conn.em;

    const links = async (): Promise<number[][]> => {
      const result = await rawQuery(
        `SELECT ${q("post_id")} AS p, ${q("tag_id")} AS t FROM ${q(tables.link)} ORDER BY ${q("post_id")}, ${q("tag_id")}`,
      );
      const rows: any[] = Array.isArray(result) ? result : (result?.rows ?? []);
      return rows.map((row) => [Number(row.p), Number(row.t)]);
    };

    it("inserts new rows of the collection and links them with existing ones", async () => {
      const existing = await db().save(Tag, { label: "old" });
      const fresh: any = { label: "new" };

      const post = await db().save(Post, { title: "p", tags: [existing, fresh] });

      expect(typeof fresh.id).toBe("number");
      expect(await links()).toEqual(
        [[post.id, existing.id], [post.id, fresh.id]].sort((a, b) => a[1] - b[1]),
      );
      const loaded = await db().findOne(Post, { where: { id: post.id }, relations: ["tags"] });
      expect(loaded.tags.map((tag: any) => tag.label).sort()).toEqual(["new", "old"]);
    });

    it("only adds links, and saving the same collection again adds none", async () => {
      const a = await db().save(Tag, { label: "a" });
      const b = await db().save(Tag, { label: "b" });
      const post = await db().save(Post, { title: "p", tags: [a, b] });

      await db().save(Post, { id: post.id, title: "p2", tags: [a, b] });
      await db().save(Post, { id: post.id, title: "p3", tags: [b.id] });

      expect(await links()).toEqual([[post.id, a.id], [post.id, b.id]]);
    });

    it("deleting the owner removes its links and keeps the tags", async () => {
      const post = await db().save(Post, { title: "p", tags: [{ label: "a" }] });

      await db().delete(Post, { id: post.id });

      expect(await links()).toEqual([]);
      expect(await db().count(Tag)).toBe(1);
    });
  },
);
