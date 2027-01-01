/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: model-based check of children that change their parent
 * from their own side, while loaded collections go on holding them.
 *
 * Seeded random sequences load folders with their files, point files at other
 * folders by the relation, a bare key, `null`, a collection or updateMany(),
 * take files out of collections they no longer belong to, rename both, add and
 * remove rows, and flush. The model keeps the folder each file belongs to, by
 * the last statement about it. After every flush the tables and the relation
 * of every file must agree with it, and a second flush must write nothing.
 *
 * Replay a failure with `BUFFER_MODEL_SEED=<seed>`; `BUFFER_MODEL_RUNS` and
 * `BUFFER_MODEL_OPS` widen a run locally.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, OneToMany, PrimaryGeneratedColumn, RelationColumn } from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";

const OPS_PER_RUN = Number(process.env.BUFFER_MODEL_OPS ?? 40);
const SEEDS = process.env.BUFFER_MODEL_SEED
  ? [Number(process.env.BUFFER_MODEL_SEED)]
  : Array.from({ length: Number(process.env.BUFFER_MODEL_RUNS ?? 30) }, (_, i) => i + 1);

/** mulberry32: a small seeded PRNG, so a failing run can be replayed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function defineEntities() {
  @Entity({ name: "bmc_folder" })
  class Folder {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @OneToMany(() => File, { mappedBy: "folder", cascade: true }) files!: File[];
  }

  @Entity({ name: "bmc_file" })
  class File {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @ManyToOne(() => Folder, (folder: Folder) => folder.files)
    @RelationColumn({ name: "folder_id", type: "int", nullable: true })
    folder!: any;
  }

  return { Folder, File };
}

type Entities = ReturnType<typeof defineEntities>;

async function runSequence(em: any, E: Entities, orphanRemoval: boolean, seed: number): Promise<void> {
  const rand = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const word = (): string => `n${Math.floor(rand() * 1000)}`;
  const trace: string[] = [];
  const check = (actual: unknown, expected: unknown, what: string): void => {
    const [got, want] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (got === want) return;
    throw new Error(
      `seed ${seed}, orphanRemoval ${orphanRemoval}: ${what}\n  expected ${want}\n  actual   ${got}\n` +
        trace.map((line, i) => `  ${i + 1}. ${line}`).join("\n"),
    );
  };

  await em.query("DELETE FROM bmc_file");
  await em.query("DELETE FROM bmc_folder");
  const stored: number[] = [];
  for (let i = 0; i < 4; i++) {
    const folder = await em.save(E.Folder, { name: word() });
    stored.push(folder.id);
    for (let j = Math.floor(rand() * 4); j > 0; j--) await em.save(E.File, { name: word(), folder });
  }

  const buf = em.buffer({ orphanRemoval });
  const folders = new Set<any>();
  /** The folder of every file the buffer knows, and the files taken out of its collection. */
  const owner = new Map<any, any>();
  const orphans = new Set<any>();
  /** A file is moved once per flush: two statements in one flush have no order. */
  const moved = new Set<any>();
  /** The names of the files an updateMany() with an operator took out of tracking: their instances are old. */
  const released = new Map<any, string>();
  /** What was queued since the last flush. A rollback does not queue it again. */
  let queued: Array<() => void> = [];
  const queue = (work: () => void): void => {
    work();
    queued.push(work);
  };
  const label = (row: any): string => (row ? `#${row.id ?? "new"}(${row.name})` : "none");

  const flush = async (): Promise<void> => {
    if (rand() < 0.3) {
      trace.push("flush, rolled back");
      const undo = new Error("undo");
      await em.transaction(async () => {
        await buf.flush();
        throw undo;
      }).catch((error: unknown) => {
        if (error !== undo) throw error;
      });
      for (const work of queued) work();
    }
    trace.push("flush");
    await buf.flush();
    queued = [];
    for (const file of orphans) owner.delete(file);
    orphans.clear();
    moved.clear();

    const byId = (a: any[], b: any[]): number => a[0] - b[0];
    const known = new Set([...owner.keys()].map((file) => file.id));
    const rows = (await em.query("SELECT id, name, folder_id FROM bmc_file ORDER BY id")) as any[];
    const loaded = new Set([...folders].map((folder) => folder.id));
    check(
      rows.filter((row) => known.has(row.id) || loaded.has(row.folder_id)).map((row) => [row.id, row.name, row.folder_id]),
      [...owner].map(([file, folder]) => [file.id, released.get(file) ?? file.name, folder?.id ?? null]).sort(byId),
      "the files differ",
    );
    check(
      ((await em.query("SELECT id, name FROM bmc_folder ORDER BY id")) as any[])
        .filter((row) => loaded.has(row.id)).map((row) => [row.id, row.name]),
      [...folders].map((folder) => [folder.id, folder.name]).sort(byId),
      "the folders differ",
    );
    for (const [file, folder] of owner) {
      if (released.has(file)) continue;
      const own = await file.folder;
      // A new file has no lazy relation: after updateMany() only its key property says where it is.
      const id = own === undefined ? file.folderId : own;
      check(typeof id === "object" ? (id?.id ?? null) : id, folder?.id ?? null, `the folder of file ${label(file)} differs`);
    }
    check(await buf.flush(), { updates: 0, inserts: 0, deletes: 0 }, "a second flush writes");
  };

  const movable = (): any[] => [...owner.keys()].filter((file) => !moved.has(file) && !orphans.has(file) && !released.has(file));
  const held = (): Array<[any, any]> =>
    [...folders].flatMap((f) => f.files.filter((file: any) => !released.has(file)).map((file: any) => [f, file]));
  const ops: Array<{ when: () => boolean; run: () => Promise<void> | void }> = [
    {
      when: () => stored.length > 0,
      run: async () => {
        // A file may have moved here in the buffer: flush first, so the read shows it.
        await flush();
        const id = stored.splice(Math.floor(rand() * stored.length), 1)[0];
        const relations = rand() < 0.5 ? ["files"] : { files: { relations: { folder: true } } };
        const folder = await buf.findOne(E.Folder, { where: { id }, relations });
        folders.add(folder);
        for (const file of folder.files) owner.set(file, folder);
        trace.push(`load folder ${label(folder)} with [${folder.files.map(label)}]`);
      },
    },
    {
      when: () => folders.size > 0,
      run: () => {
        const folder = pick([...folders]);
        trace.push(`rename folder ${label(folder)}`);
        folder.name = word();
      },
    },
    {
      when: () => owner.size > released.size,
      run: () => {
        const file = pick([...owner.keys()].filter((candidate) => !released.has(candidate)));
        trace.push(`rename file ${label(file)}`);
        file.name = word();
      },
    },
    {
      when: () => movable().length > 0,
      run: () => {
        const file = pick(movable());
        const to = rand() < 0.2 ? null : pick([...folders]);
        const bare = to !== null && to.id !== undefined && rand() < 0.3;
        file.folder = bare ? to.id : to;
        trace.push(`point file ${label(file)} at ${bare ? "the key of " : ""}folder ${label(to)}`);
        owner.set(file, to);
        moved.add(file);
      },
    },
    {
      when: () => movable().length > 0,
      run: () => {
        const file = pick(movable());
        const to = pick([...folders].filter((folder) => !folder.files.includes(file)));
        if (!to) return;
        to.files.push(file);
        trace.push(`add file ${label(file)} to folder ${label(to)}`);
        owner.set(file, to);
        moved.add(file);
      },
    },
    {
      when: () => movable().length > 0,
      run: async () => {
        await flush();
        const file = pick(movable());
        const to = pick([...folders].filter((folder) => folder.id !== undefined));
        if (!file || !to) return;
        queue(() => buf.updateMany(E.File, { where: { id: file.id }, set: { folderId: to.id } }));
        trace.push(`updateMany file ${label(file)} to folder ${label(to)}`);
        owner.set(file, to);
        await flush();
      },
    },
    {
      // Nothing tracks the files after this, but the loaded collections go on holding them.
      when: () => movable().length > 0 && rand() < 0.3,
      run: async () => {
        await flush();
        const file = pick(movable());
        const to = pick([...folders].filter((folder) => folder.id !== undefined));
        if (!file || !to) return;
        for (const known of owner.keys()) if (!released.has(known)) released.set(known, known.name);
        const name = word();
        queue(() => buf.updateMany(E.File, { where: { id: { in: [file.id] } }, set: { name, folderId: to.id } }));
        trace.push(`updateMany file ${label(file)}, by an operator, to folder ${label(to)} and name ${name}`);
        released.set(file, name);
        owner.set(file, to);
        await flush();
      },
    },
    {
      when: () => held().length > 0,
      run: () => {
        const [folder, file] = pick(held());
        // Taken out of a collection it was just added to, it stays where it was.
        if (moved.has(file) && owner.get(file) === folder) return;
        folder.files.splice(folder.files.indexOf(file), 1);
        trace.push(`take file ${label(file)} out of folder ${label(folder)}`);
        if (!owner.has(file)) return;
        // Put back before the flush, the collection would show no change.
        moved.add(file);
        const at = owner.get(file);
        if (orphanRemoval && (at === folder || at === null)) orphans.add(file);
      },
    },
    {
      when: () => folders.size > 0,
      run: () => {
        const folder = pick([...folders]);
        const file: any = Object.assign(new E.File(), { name: word() });
        if (rand() < 0.5) {
          folder.files.push(file);
          trace.push(`add a new file ${file.name} to folder ${label(folder)}`);
        } else {
          file.folder = folder;
          queue(() => buf.persist(file));
          trace.push(`persist a new file ${file.name} that names folder ${label(folder)}`);
        }
        owner.set(file, folder);
        moved.add(file);
      },
    },
    {
      when: () => folders.size < 6,
      run: () => {
        const folder: any = Object.assign(new E.Folder(), { name: word(), files: [] });
        queue(() => buf.persist(folder));
        trace.push(`persist a new folder ${folder.name}`);
        folders.add(folder);
      },
    },
    {
      when: () => folders.size > 1,
      run: async () => {
        await flush();
        const folder = pick([...folders]);
        queue(() => buf.remove(folder));
        trace.push(`remove folder ${label(folder)}`);
        folders.delete(folder);
        for (const [file, at] of [...owner]) if (at === folder) owner.delete(file);
        await flush();
      },
    },
    { when: () => true, run: flush },
  ];

  for (let i = 0; i < OPS_PER_RUN; i++) {
    const op = pick(ops.filter((candidate) => candidate.when()));
    try {
      await op.run();
    } catch (error) {
      const { message } = error as Error;
      if (message.startsWith(`seed ${seed}`)) throw error;
      check(message, "no error", "an operation threw");
    }
  }
  await flush();
}

describe("[Integration] SQLite: WriteBuffer model-based check of children that change their parent", () => {
  let conn: TestConnectionResult;
  let E: Entities;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      },
    );
    (conn.em as any).extend(bufferPlugin());
  });

  afterAll(() => conn.cleanup());

  it.each([false, true])("matches the model (orphanRemoval %p)", async (orphanRemoval) => {
    for (const seed of SEEDS) await runSequence(conn.em, E, orphanRemoval, seed);
  });
});
