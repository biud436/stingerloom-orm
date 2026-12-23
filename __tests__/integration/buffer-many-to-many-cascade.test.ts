/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WriteBuffer `@ManyToMany` cascades on a real PostgreSQL / MySQL (MariaDB),
 * row by row and in multi-row statements: the new rows of a collection are
 * inserted before the join-table rows that reference them, whether the
 * database or the application makes their keys, and a link that is already
 * there is left alone when `persist()` updates an existing row or when the
 * other side of the relation wrote it first.
 *
 * The behavior itself is covered by
 * __tests__/integration/sqlite/buffer-many-to-many-cascade.test.ts and
 * __tests__/integration/sqlite/buffer-many-to-many-inverse.test.ts
 */
import "reflect-metadata";
import { Entity, Column, ManyToMany, PrimaryColumn, PrimaryGeneratedColumn } from "../../src";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const suffix = String(Date.now()).slice(-6);

describe.each(getTestDrivers())(
  "[Integration] $label: WriteBuffer @ManyToMany cascade",
  ({ options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    let Page: any;
    let Tag: any;
    let Label: any;
    // Join tables first: they reference the others.
    const tables = {
      pageTags: `bm2m_page_tags_${suffix}`,
      pageLabels: `bm2m_page_labels_${suffix}`,
      page: `bm2m_page_${suffix}`,
      tag: `bm2m_tag_${suffix}`,
      label: `bm2m_label_${suffix}`,
    };

    beforeAll(async () => {
      conn = await createTestConnection(
        { ...options, synchronize: true, logging: false, plugins: [bufferPlugin()] },
        () => {
          @Entity({ name: tables.page })
          class M2MPage {
            @PrimaryColumn({ type: "varchar", length: 40 }) slug!: string;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @ManyToMany(() => M2MTag, {
              cascade: true,
              joinTable: { name: tables.pageTags, joinColumn: "page_slug", inverseJoinColumn: "tag_id" },
            })
            tags!: any[];
            @ManyToMany(() => M2MLabel, {
              cascade: true,
              joinTable: { name: tables.pageLabels, joinColumn: "page_slug", inverseJoinColumn: "label_code" },
            })
            labels!: any[];
          }

          @Entity({ name: tables.tag })
          class M2MTag {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @ManyToMany(() => M2MPage, { mappedBy: "tags" })
            pages!: any[];
          }

          @Entity({ name: tables.label })
          class M2MLabel {
            @PrimaryColumn({ type: "varchar", length: 40 }) code!: string;
            @Column({ type: "varchar", length: 40 }) name!: string;
          }

          Page = M2MPage;
          Tag = M2MTag;
          Label = M2MLabel;
          return { entities: [M2MPage, M2MTag, M2MLabel] };
        },
      );
    }, 60000);

    afterAll(async () => {
      for (const table of Object.values(tables)) {
        try {
          await dropTestTable(table);
        } catch {
          // ignore
        }
      }
      if (conn) await conn.cleanup();
    });

    const make = (Class: any, values: Record<string, unknown>): any =>
      Object.assign(new Class(), values);

    it.each([
      ["row by row", "r", {}],
      ["batched", "b", { batchInsert: true, batchUpdate: true }],
    ])("inserts, links and unlinks the rows of both kinds of key (%s)", async (_how, prefix, bufferOptions) => {
      const read = async (): Promise<any[]> => {
        const found: any[] = await conn.em.find(Page, {
          where: { slug: [`${prefix}1`, `${prefix}2`] },
          relations: ["tags", "labels"],
          orderBy: { slug: "ASC" },
        } as any);
        return found.map((p) => [
          p.name,
          p.tags.map((t: any) => t.name).sort().join(),
          p.labels.map((l: any) => l.name).sort().join(),
        ]);
      };
      const tag = (name: string): any => make(Tag, { name });
      const label = (name: string): any => make(Label, { code: `${prefix}-${name}`, name });

      const buf = conn.em.buffer(bufferOptions);
      const [shared, queued] = [tag("shared"), tag("queued")];
      const one = make(Page, { slug: `${prefix}1`, name: "one", tags: [shared, queued], labels: [label("x")] });
      const two = make(Page, { slug: `${prefix}2`, name: "two", tags: [shared], labels: [] });
      buf.persist(one).persist(two).persist(queued);

      // Two pages, two tags, a label and four links.
      expect(await buf.flush()).toEqual({ inserts: 9, updates: 0, deletes: 0 });
      expect(await read()).toEqual([["one", "queued,shared", "x"], ["two", "shared", ""]]);

      // New rows on entities with no other change, and a link taken away.
      two.tags.push(tag("late"));
      two.labels.push(label("y"), one.labels[0]);
      one.tags = [queued];

      expect(await buf.flush()).toEqual({ inserts: 5, updates: 0, deletes: 1 });
      expect(await read()).toEqual([["one", "queued", "x"], ["two", "late,shared", "x,y"]]);

      // The page exists: one of the two links does too.
      const again = conn.em.buffer(bufferOptions);
      again.persist(
        make(Page, { slug: `${prefix}1`, name: "one again", tags: [make(Tag, { id: queued.id }), shared.id] }),
      );
      expect(await again.flush()).toEqual({ inserts: 1, updates: 1, deletes: 0 });
      expect(await read()).toEqual([["one again", "queued,shared", "x"], ["two", "late,shared", "x,y"]]);
    });

    it("links and unlinks from the inverse side, and skips a link the other side wrote", async () => {
      const buf = conn.em.buffer();
      const kept = make(Page, { slug: "i1", name: "kept", tags: [] });
      const tag = make(Tag, { name: "inverse", pages: [kept, make(Page, { slug: "i2", name: "dropped" })] });
      buf.persist(tag).persist(kept);
      expect(await buf.flush()).toEqual({ inserts: 5, updates: 0, deletes: 0 });

      tag.pages = [kept, make(Page, { slug: "i3", name: "added" })];
      kept.tags.push(tag);

      expect(await buf.flush()).toEqual({ inserts: 2, updates: 0, deletes: 1 });
      const found: any = await conn.em.findOne(Tag, { where: { id: tag.id }, relations: ["pages"] } as any);
      expect(found.pages.map((p: any) => p.name).sort()).toEqual(["added", "kept"]);
    });

    it.each([
      ["without a key", "tags", "ORM_INVALID_QUERY", () => make(Tag, { name: "unsaved" })],
      ["with a chosen key", "labels", "ORM_FK_VIOLATION", () => make(Label, { code: "unsaved", name: "unsaved" })],
    ])("rolls back over an unsaved row %s that nothing inserts", async (_which, relation, code, unsaved) => {
      const slug = `u-${relation}`;
      const buf = conn.em.buffer({ cascade: false, manyToManySync: true });
      const page = make(Page, { slug, name: "page", [relation]: [unsaved()] });
      buf.persist(page);

      await expect(buf.flush()).rejects.toMatchObject({ code });
      expect(await conn.em.findOne(Page, { where: { slug } } as any)).toBeNull();

      buf.persist(page[relation][0]);
      expect(await buf.flush()).toEqual({ inserts: 3, updates: 0, deletes: 0 });
    });
  },
);
