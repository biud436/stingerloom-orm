/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `cascade` on `@ManyToMany`: save() links the rows the collection holds,
 * inserting the new ones first. It only adds links: a row left out of the
 * collection stays linked until detachRelation() removes it.
 *
 * Before: no write path read `@ManyToMany` metadata. `cascade` was accepted
 * and did nothing: the join table stayed empty, a new tag was never
 * inserted, and nothing said so.
 *
 * PG / MariaDB: __tests__/integration/many-to-many-cascade.test.ts
 */
import "reflect-metadata";
import { Entity } from "../../../src/decorators/Entity";
import { Column } from "../../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { ManyToMany } from "../../../src/decorators/ManyToMany";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";
import { EntityManager } from "../../../src/core/EntityManager";
import { Logger } from "../../../src/utils/Logger";

@Entity({ name: "mmc_tags" })
class MmcTag {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) label!: string;
  @ManyToMany(() => MmcPost, { mappedBy: "tags", cascade: ["insert"] })
  posts!: MmcPost[];
}

@Entity({ name: "mmc_posts" })
class MmcPost {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @ManyToMany(() => MmcTag, {
    cascade: true,
    joinTable: { name: "mmc_post_tags", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })
  tags!: MmcTag[];
}

@Entity({ name: "mmc_labels" })
class MmcLabel {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) name!: string;
}

@Entity({ name: "mmc_notes" })
class MmcNote {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) body!: string;
  @ManyToMany(() => MmcLabel, {
    joinTable: { name: "mmc_note_labels", joinColumn: "note_id", inverseJoinColumn: "label_id" },
  })
  labels!: MmcLabel[];
}

describe("[Integration] SQLite: @ManyToMany cascade", () => {
  let em: EntityManager;
  const warnings: string[] = [];

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [MmcTag, MmcPost, MmcLabel, MmcNote] });
  });

  afterAll(async () => {
    Logger.reset();
    await em.propagateShutdown();
  });

  beforeEach(async () => {
    warnings.length = 0;
    Logger.setOutput((message) => {
      if (message.includes("WARN")) warnings.push(message);
    });
    for (const table of ["mmc_post_tags", "mmc_note_labels", "mmc_posts", "mmc_tags", "mmc_notes", "mmc_labels"]) {
      await em.query(`DELETE FROM ${table}`);
    }
  });

  const links = async () =>
    ((await em.query("SELECT post_id, tag_id FROM mmc_post_tags ORDER BY post_id, tag_id")) as any[]).map(
      (row) => [Number(row.post_id), Number(row.tag_id)],
    );
  const labelsOf = async (id: number) =>
    (await em.findOne(MmcPost, { where: { id }, relations: ["tags"] }))!.tags
      .map((tag) => tag.label)
      .sort();

  it("inserts new rows of the collection and links them", async () => {
    const tags: any[] = [{ label: "a" }, { label: "b" }];
    const post = await em.save(MmcPost, { title: "p", tags } as any);

    expect(await labelsOf(post.id)).toEqual(["a", "b"]);
    // The new rows' keys are written back onto the caller's objects.
    expect(tags.every((tag) => typeof tag.id === "number")).toBe(true);
    expect(await links()).toEqual(tags.map((tag) => [post.id, tag.id]));
  });

  it("links existing rows given as objects, as key-only objects or as bare keys", async () => {
    const a = await em.save(MmcTag, { label: "a" });
    const b = await em.save(MmcTag, { label: "b" });
    const c = await em.save(MmcTag, { label: "c" });

    const post = await em.save(MmcPost, { title: "p", tags: [a, b.id, { id: c.id }] } as any);

    expect(await links()).toEqual([[post.id, a.id], [post.id, b.id], [post.id, c.id]]);
    expect(await labelsOf(post.id)).toEqual(["a", "b", "c"]);
  });

  it("only adds links: a row left out of the collection stays linked", async () => {
    const a = await em.save(MmcTag, { label: "a" });
    const b = await em.save(MmcTag, { label: "b" });
    const post = await em.save(MmcPost, { title: "p", tags: [a] } as any);

    await em.save(MmcPost, { id: post.id, title: "p2", tags: [a, b] } as any);
    await em.save(MmcPost, { id: post.id, title: "p3", tags: [b] } as any);

    expect(await links()).toEqual([[post.id, a.id], [post.id, b.id]]);
    await em.detachRelation(MmcPost, post.id, "tags", a.id);
    expect(await links()).toEqual([[post.id, b.id]]);
  });

  it("cascades from the inverse side through the owning side's join table", async () => {
    const tag = await em.save(MmcTag, { label: "t", posts: [{ title: "from-tag" }] } as any);

    const [post] = await em.find(MmcPost, {});
    expect(post.title).toBe("from-tag");
    expect(await links()).toEqual([[post.id, tag.id]]);
  });

  it("links each row of saveMany()", async () => {
    const [first, second] = await em.saveMany(MmcPost, [
      { title: "one", tags: [{ label: "x" }] },
      { title: "two", tags: [{ label: "y" }] },
    ] as any);

    expect(await labelsOf(first.id)).toEqual(["x"]);
    expect(await labelsOf(second.id)).toEqual(["y"]);
  });

  it("rolls the links back with the transaction", async () => {
    await expect(
      em.transaction(async (tx) => {
        await tx.save(MmcPost, { title: "p", tags: [{ label: "a" }] } as any);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    expect(await links()).toEqual([]);
    expect(await em.find(MmcTag, {})).toEqual([]);
  });

  it("deleting the owner removes its links and keeps the related rows", async () => {
    const post = await em.save(MmcPost, { title: "p", tags: [{ label: "a" }] } as any);

    await em.delete(MmcPost, { id: post.id });

    expect(await links()).toEqual([]);
    expect((await em.find(MmcTag, {})).map((tag) => tag.label)).toEqual(["a"]);
  });

  it("without cascade, links nothing and reports a new row under unknownWriteKeys", async () => {
    const label = await em.save(MmcLabel, { name: "kept" });

    await em.save(MmcNote, { body: "n", labels: [label, { name: "new" }] } as any);

    expect(await em.query("SELECT * FROM mmc_note_labels")).toEqual([]);
    expect((await em.find(MmcLabel, {})).map((l) => l.name)).toEqual(["kept"]);
    expect(warnings.some((w) => w.includes('Relation "labels"') && w.includes("@ManyToMany"))).toBe(true);
  });
});
