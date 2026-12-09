/**
 * `save()` writes a generated key back onto the object it was given before
 * the `@AfterInsert()` hooks run, and `saveMany()` does the same when it saves
 * row by row. The batch INSERT `saveMany()` takes when every item is new used
 * to skip that step for an auto-increment key: the returned entities had
 * their ids, but the caller's objects never did, and the hooks saw no id.
 */
import "reflect-metadata";
import { AfterInsert, Column, Entity, PrimaryGeneratedColumn } from "../../../src";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";
import { EntityManager } from "../../../src/core/EntityManager";

const seenIds: Array<number | undefined> = [];
let failOn: string | null = null;

@Entity({ name: "smbgk_notes" })
class SmbgkNote {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "varchar", length: 40 })
  title!: string;

  @AfterInsert()
  recordId() {
    if (this.title === failOn) throw new Error(`afterInsert failed for ${this.title}`);
    seenIds.push(this.id);
  }
}

describe("[Integration] SQLite: saveMany batch INSERT writes generated keys back", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [SmbgkNote] });
  });

  afterAll(async () => {
    await (em as unknown as { destroy?: () => Promise<void> }).destroy?.();
  });

  beforeEach(() => {
    seenIds.length = 0;
    failOn = null;
  });

  it("sets each input's id to the id of the row saved for it", async () => {
    const inputs: Partial<SmbgkNote>[] = [{ title: "a" }, { title: "b" }];

    const saved = await em.saveMany(SmbgkNote, inputs);

    expect(saved.map((note) => note.id)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(inputs.map((input) => input.id)).toEqual(saved.map((note) => note.id));
  });

  it("gives the afterInsert hooks the generated id", async () => {
    const inputs = ["c", "d"].map((title) => Object.assign(new SmbgkNote(), { title }));

    const saved = await em.saveMany(SmbgkNote, inputs);

    expect(seenIds).toEqual(saved.map((note) => note.id));
  });

  it("takes the ids back off the inputs when the call fails", async () => {
    failOn = "f";
    const inputs = ["e", "f"].map((title) => Object.assign(new SmbgkNote(), { title }));

    await expect(em.saveMany(SmbgkNote, inputs)).rejects.toThrow("afterInsert failed for f");

    expect(inputs.map((input) => input.id)).toEqual([undefined, undefined]);
    expect(await em.count(SmbgkNote, { title: "e" })).toBe(0);
  });
});
